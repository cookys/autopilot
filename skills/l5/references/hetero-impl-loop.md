# /l5 — hetero implementation loop (per-level reference)

> Level-specific long-form for the `/l5` shell. Common front-door semantics
> (startup presets, foreman topology) live in
> [`../../ceo-agent/references/level-front-door.md`](../../ceo-agent/references/level-front-door.md),
> and the depth-0 half (depth-0 control loop, qc@depth-0, merge-back, worktree GC,
> run-summary ledger) in
> [`../../ceo-agent/references/depth0-control-loop.md`](../../ceo-agent/references/depth0-control-loop.md) —
> read those FIRST. This file covers only what `/l5` adds on top of `/l4`.

## What /l5 changes vs /l4

Identical to `/l4` (background worktree-isolated foreman, depth-0 control loop +
authoritative qc) except the IMPLEMENTER is orchestrated by the engine CLI and
dispatched through the canonical `engine implement-review` path:

- **Implementation** is dispatched via [`../../../bin/autopilot.js`](../../../bin/autopilot.js)
  `engine implement-review`, which internally invokes
  [`../../../scripts/dispatch-hetero.sh`](../../../scripts/dispatch-hetero.sh) with an
  **immutable base SHA** and cgroup containment. Verification is by **git artifacts**
  (commit/diff/cleanliness), never agent self-report.
- **Review** (spec and code) runs the resolved decorrelated reviewer engine instead
  of Claude — the reviewer is a DIFFERENT engine family than the generator.
- **Harness & telemetry**: depth-0 runs independent verifications
  (`independent_harness:on` ⇒ depth-0 builds its own adversarial harness and never
  trusts the implementer's green) and captures diff-domain metrics per project config.

`scripts/dispatch-foreman.sh` is a non-Claude (kimi) foreman rail: it holds the
orchestration loop in a dispatcher-created worktree, drives hands through
`dispatch-hetero.sh` and review through `dispatch-review.sh`, and leaves the
verdict at depth 0 (header of the script; `references/hetero-dispatch.md` § A
non-Claude foreman). `/l5` does not wire this script in automatically. The
default path stays `engine implement-review`. In this reference the script
otherwise appears only in the clone-per-unit recipe under Parallel units.

## Roster resolution (single source of truth)

Resolve the roster and execution parameters ONCE from
[`../../../scripts/resolve-review-loop.sh`](../../../scripts/resolve-review-loop.sh)
and treat its output as the only source of truth — never hardcode models, effort
levels, or runners inline. Fields consumed by the loop:

- `reviewer_engine` / `reviewer_effort` / `reviewer_runner`
- `reviewer_engine_low_risk` / `reviewer_effort_low_risk` — risk-tiered overlay: BOTH
  set AND computed `review_risk=low` ⇒ the per-round loop reviewer is this pair (same
  runner); high risk or any empty key ⇒ `reviewer_engine`/`reviewer_effort`. qc_panel
  is unaffected. (Selection rule canonical in front-door § roster notes; the engine
  CLI applies it automatically in `reviewDiff`.)
- `implementer_engine` / `implementer_effort` / `implementer_runner`
- `review_diff_scope` (`full` default; `incremental-mitigated` semantics — including
  the mandatory full re-reads and the full-suite harness requirement — are specified
  in front-door § "Heterogeneous engine loop details (/l5 and /l6)")
- `on_family_conflict` (`fallback` default) — same-family reviewer×implementer conflicts
  substitute a cross-family qualified scorecard-ladder row instead of hard-blocking the
  in-loop review (guards + allowlist in front-door § roster notes; `block` restores the
  pre-v2.32.25 hard block)
- `independent_harness`, `qc_panel`, `qc_panel_aggregation`
- `reviewer_endpoint` / `implementer_endpoint` (declarative `--endpoint`; credentials
  populate from `~/.autopilot/endpoints.env` via `load-endpoints-env.sh` +
  `resolve-endpoint.sh` — an empty field means no `--endpoint`, byte-identical env path)

## Live sensing

Foreman dispatch is never fire-and-forget: depth-0 pre-assigns the run-ledger
path, the foreman heartbeats it, and depth-0 watches
`node scripts/watch-foreman.js --ledger <path>` (background + task-notification
on CC; `--once` snapshot **only at a stage boundary** elsewhere). Ritual +
report-only discipline: front-door § "Live sensing". Foreman wait on leaves is
notification-only — see `/l5` Hard rules and `scripts/check-foreman-polling.js`,
and wait with `fleet watch` with `timeout_s` bound to the fleet task (task notifications drop).

The rail emits a waiting condition event when a hand stops with question_suspected.
When a CONDITION line disagrees with what you expect, get the on-disk picture
before acting: `node scripts/agent-liveness-check.js --repo-root <repo>` reports
base head + age, per-worktree dirty/ahead/behind, newest write, lock holders and
disk headroom as facts, never a verdict. The watcher already consults the
lease's worktree, so `dead reason=owner_absent` now means the tree was idle too
— but only `owner_absent_worktree_absent` is real death evidence.

## Capability-state surface rule

Before the **first implementation dispatch** of a unit, surface these roster values to the operator
when present. They describe one situation — the capability picture the run is about to proceed under —
so they are one rule, not five; a healthy run surfaces nothing.

- every string in `capability_warnings` (an engine was demoted, or lacks native skill support);
- `quota_reset_at` when non-null — say **a** configured engine's quota is constrained and when it
  clears. **Do not name a role**: the roster emits no per-role quota value, so the role the producer
  selected is not recoverable and any attribution would be invented;
- `capability_state_source` when it is exactly `none` — "capability-state consultation is off for this
  project; these values were not read from the capability store". Only `none`: the resolver
  distinguishes it from `unknown`, which means consulted-but-no-fresh-data;
- `skill_mode_requested` when it is `auto` **and** `skill_mode_effective` is `off` — skill transport was
  requested automatically and resolved to none. Only that pair: `off`/`prompt`/`native` pass through
  unchanged, so `auto` is the only mode that can diverge, and `auto → prompt` is ordinary resolution;
- `domain_source` whenever `work_domain` is reported, so a reader knows whether the domain was declared
  or inferred.

Rationale and evidence: `project/plans/_archive/2026/07/2026-07-25-roster-field-report.md` §1c — a plain path, not a
link: `docs/` is outside the Codex plugin payload, so a relative link here escapes it (`codex-plugin-package` test).

## Stage-3 coordination boundary

`watch-foreman.js` remains a report-only sensor. If a depth-0 controller is
explicitly authorized to use adaptive recovery, it must call the ledger
`stage-coordinate` rail with the exact generation/nonce and preserve the fixed
inquiry → bounded wait → identity re-observation → bounded termination →
reconciliation → one same-lineage replacement order. The gate is off by default;
unreadable identity, D-state, held resources, or stale quietness without an
inquiry is `unknown` and cannot be acted on. See the canonical Stage-3 contract
in [`references/orchestrator-state-machine.md`](../../../references/orchestrator-state-machine.md).

## Verify-first wiring rule

When `resolve-review-loop.sh` emits `verify_first: true`, the foreman MUST pass
`--verify-cmd` to `engine implement-review` using the unit's objective check:
the independent harness command or unit test suite invocation. The dispatcher
authors this command; never derive it from the implementer. Evidence: bench
2026-07-07 found reviewer-judge loops on capable models cost 4-12x or regress,
while verify-first eliminated both. `verify_first_signal_unused: true` in a run
summary is a protocol deviation to record.

## Wired runners

`codex`, `agy`/Gemini, `grok`, `cc-shim` (Anthropic-compatible endpoints — MiniMax-M3,
GLM, …). Recipes, preconditions, and the outcome table live in
[`../../../references/hetero-dispatch.md`](../../../references/hetero-dispatch.md).

## Depth-0 recipe for one managed deliverable (measured 2026-09-14, autopilot on itself)

The order below is what the rails actually accept; every step that cost a grant attempt when
done differently is marked. Paths are this repo's; a consumer substitutes its own.

0. **Generator** (steps 1-3 and 5 mechanical parts): once the plan is written and committed,
   (`<plans_dir>` is `bash scripts/resolve-project-paths.sh --field plans_dir`, without a trailing `/`) `node scripts/scaffold-mission.js --plan <plans_dir>/<stem>.md --output-path <p>... [--create <p>...]
   --verify-cmd <cmd>...` writes the rubric (when absent), sources manifest, one-node graph (codex
   mirrors added, verify commands pre-checked for the intake argv shape; when `--required-change-path`
   is set, `node scripts/affected-suites.js --run --files` for those paths is appended unless
   `--no-affected-suites` is passed or the same command is already a `--verify-cmd`) and the repo-bound
   task-authority envelope under `<git-common-dir>/autopilot-scaffold/`, then self-checks them with
   `mission-execution-graph-check.js`. It prints the INDEX row, routing-config edit, legacy-reconcile,
   `prepare` and `grant` commands as `next_steps` and runs none of them; running the verify commands
   at a detached base checkout (step 3) stays yours. `--check` validates without writing.
1. **Plan + rubric** (content-bound): `<plans_dir>/<date>-<slug>.md` and `.rubric.md`; one plan id
   maps to exactly ONE graph node, so a plan whose phases must ship separately needs one plan
   file per campaign. Register it before Step 3: paste `check-plan-graduation.js
   --register-template <stem>`'s row into the INDEX from `bash scripts/resolve-project-paths.sh --field index` (Version `active`) —
   `mission-execution-graph-check.js` refuses an unregistered plan's `spec.path`
   (`spec_plan_unregistered`) at admission.
2. **Sources manifest** `docs/mission-<slug>-sources.json` with both sha256s; derive ids with
   `loadSourceCoverageManifest` from `scripts/mission-execution-graph-check.js`.
3. **Graph** `docs/mission-<slug>-execution-graph.json`: one node, `campaign.output_paths` naming
   every file the hand may touch INCLUDING each codex mirror (`--mirror-roots
   <(scripts/sync-codex-plugin-skills.sh --mirror-roots-json)` refuses a missing one at check
   time); `required_paths` must sit inside `allowed_path_prefixes`; `spec.path`/`section` must
   exist at the base commit — commit the plan BEFORE admission or admission says
   `spec.path missing at base`. Run EVERY `verification_commands` entry at the base commit before
   sealing — in a DETACHED scratch checkout, because that is how the rail runs them
   (`campaign-verification.js` attests a detached, immutable checkout; 2026-09-17: a suite that
   reads `symbolic-ref HEAD` was green on the depth-0 branch and red in-rail, and the rail kept
   only digests): a suite that is red at base fails the hand's acceptance after the paid round and the
   rail then cannot even journal the stop (2026-09-16, two suites red since a config change). The
   managed `full_suite` station reuses an identity-equal GREEN verification receipt (same tree,
   sealed argv, env) instead of running the commands a second time unless `full_suite_reuse` is
   sealed false. Which suites count as acceptance, and when depth-0 runs the full suite instead,
   is fixed by `references/evidence-discipline.md` § 65 (affected-suites, never a hand-picked list).
4. `.claude/mission-routing-config.json` → the new graph + sources; then
   `scripts/mission-terminal-reconcile.js legacy --repo-root . --graph-digest <digest>` (the
   legacy B/C disposition is bound to the current graph digest; without it admission fails with
   `exact legacy B/C terminal disposition is invalid`).
5. **Task authority**: build with the kernel, never by hand —
   `freezeTaskAuthorityEnvelope({taskId, policy, policyHash, intent, acceptance:{contract_hash:
   <plan sha>, criteria_hash: <rubric sha>, required_evidence}, resourceCeiling, escalationPolicy,
   finishReceiptSchema, effectPermissions, dataEgressRules, missionAuthority:{repoIdentity:
   'git-common-dir:<common dir>', graphDigest}})` with `policy`/`policyHash` from
   `resolveGovernancePolicy(.claude/owner-kernel-governance.json)`. Caller-supplied
   `authority_status` / `mission_lineage_id` are refused.
5b. **Plan hetero loop BEFORE the marker** (measured 2026-09-15): run `dispatch-plan-review.js` while
    no l5 marker is active — under one, codex seats die with `active session-mode=l5 blocks
    non-strict dispatch` and the artifact records an empty envelope. Manifest seats without an
    endpoint write `@none`, not null. A MiniMax seat that format-faults twice makes the generation
    `transport_exhausted` with ZERO ratified findings; swap the second family (codex/GLM) with a
    fresh `--state-dir`. Folding a finding changes the plan sha, so re-run the freeze chain
    (sources sha → graph ids → graph check → legacy reconcile → authority) after every fold; take
    the receipt (`check-phase-review-receipt.js --plan-artifact --dispositions`; `candidate_blocker:
    true|false` is mandatory only on the plan-artifact side, not on dispositions) on the REVIEWED
    bytes, then fold and re-freeze.
    The rubric is frozen at G1: write it as PROPERTIES (what must hold), never as the mechanism
    (which git command); when a G1 blocker falsifies the rubric's own wording, the fold cannot be
    reviewed under it (`frozen rubric/manifest drifted`) and the only path is a new
    `logical_plan_id` AND a new `--ticket` (the old ticket stays bound to the old id), keeping the
    earlier generation's artifact and dispositions as evidence (2026-09-17).
6. `node scripts/session-mode.js set --level l5 --size <XS|S|M|L|XL> [--urgent] [--bug] --repo-root <repo>` → `READY`. First check
   `~/.autopilot/session-mode/` for another ACTIVE managed marker of this repo: the bridge checks
   only your own marker (`session_id` == `CLAUDE_CODE_SESSION_ID`), so another session's marker no
   longer blocks intake; with `CLAUDE_CODE_SESSION_ID` unset it still scans every marker and one
   with a different graph digest blocks. If a marker's deliverable is already integrated, retire it with evidence —
   `node scripts/session-mode.js retire --session <id> --integration-receipt <record-integration
   receipt>` re-derives lineage claim + git ancestry (v2.36.48); never delete a marker by hand.
6b. Run `bash scripts/resolve-review-loop.sh --check-scorecard --field override_admitted_seats` and
    read the stderr notes (packet-tier seats stay on the managed rail; a none-tier runner is a ⚠
    refusal at intake; a cleanroom-tier runner is an advisory — intake probes the isolation
    boundary before spend). Every `qc_panel[N]` without evidence must be pinned first
    (`engine-capability-state.js pin-seat --role qc_panel …`); else intake refuses with
    `final_panel_seat_unqualified`. List one more `qc_panel` seat than `min_panel_size` to
    keep a standby; intake snapshots the admitted seats beside the contract.
7. One plan file yields ONE source plan id and the graph checker maps each plan id to exactly one node, so
   a plan with two deliverables ships as two lineages sealing the same plan bytes (2-C: `NODE=station`, then
   `NODE=packet`); each graph must still claim every rubric id (a coverage rule, not the node's acceptance).
   `mission prepare --repo . --authority <envelope> --graph <graph> --out prepared.json`, then
   `mission grant --repo . --prepared prepared.json --node <id>` → `contract_path`, `seal_path`,
   `branch`, `base_sha`. Each grant is one attempt; a rejected INTAKE still consumes it.
   The other `mission` subcommands (`successor`, `init`, `consume`, `withdraw`, `control`,
   `finalize-abort`, `check`, `receipt`; `src/mission/cli.js` `COMMANDS`) are engine-internal
   or manual. `/l5` does not teach them. The graph's
   `required_paths` must exist at `base_sha` — a file the hand will CREATE goes in `authorized_creates`
   and `output_paths` only (2026-09-15: listing it burned an attempt). Changing the graph after a
   lineage exists needs a new lineage (amend `intent.objective`) — same adoption key + new digest is
   `MISSION_BINDING_MISMATCH`.
8. **Brief** ≤ 8 KB: paste `output_paths` verbatim; say the harness commits; forbid `git stash`
   and pushes; list the verify commands. State the file-deletion rule: "To delete files, use one
   standalone rm command whose targets are literal paths under the scratchpad or $TMPDIR. Never put
   rm inside sh -c / bash -c / zsh -c, a heredoc, or a for/while loop. Write briefs and other text
   files with the Write tool, not a heredoc inside bash -c." Nothing the hand cannot see (evidence dirs) may be cited
   as a reading assignment. **Commit or keep OUTSIDE the repo every depth-0 evidence file (grant
   json, brief, run outputs) before dispatch** — the contract checker refuses a dirty tree and the
   refusal consumes the attempt (2026-09-15: attempt 1).
9. Dispatch: `AUTOPILOT_LEVEL=l5 AUTOPILOT_ROOT_RUN_ID=<contract.mission_runtime.root_run_id>`
   `node bin/autopilot.js engine implement-review --campaign-contract <contract> --campaign-seal
   <seal> --mission-prepared prepared.json --prompt-file <brief> --branch <branch> --base
   <base_sha> --cwd <repo> --max-rounds 3` — do NOT pass `--campaign-ledger`: any non-canonical
   path is `campaign_ledger_path_mismatch` at intake and burns the attempt. Export ONLY `AUTOPILOT_LEVEL`
   and `AUTOPILOT_ROOT_RUN_ID` — never `AUTOPILOT_SESSION_ID`: the acceptance runner inherits the dispatch
   environment, and a suite that spawns the engine then reads YOUR live marker and goes red
   (`mission-runtime-v2`, 2026-09-18; intake matches the marker through `CLAUDE_CODE_SESSION_ID` unaided).
   Verify a candidate in a scratch checkout with `env -u AUTOPILOT_SESSION_ID` for the same reason. Watch the hands
   worktree from a report-only monitor; the artifact is the commit on `<branch>`. On
   `awaiting_disposition`, resume with `--resume --campaign-disposition-authority <file>` and
   DROP `--campaign-disposition-policy` (the two cannot be combined; cuda 2026-09-16). A park on the
   final panel needs one `reviews[]` entry per review digest it binds: PANEL (the panel `review_digest`) and,
   when the in-loop review also had findings, INLOOP (the in-loop `review_digest`); a panel-only file re-parks
   with the missing digest named in the reason. The durable
   wait pauses the wall clock (v2.36.67) — before that a late resume was `WALL_BUDGET_EXCEEDED`. Panel seats
   launch together under the remaining panel pocket (`final_panel_reserve_seconds`); each seat's
   `--timeout` is the whole remainder, not a sequential share. When the snapshot seals
   `review_station: panel`, that fan-out *is* the in-loop review station (a repair round
   reruns the panel; the terminal panel reuses the last matching receipt). On
   `awaiting_disposition` read `usage.elapsed_wall_seconds` from the journal FIRST: a resumed
   repair round costs implement + verify + panel (60 + 21 + 9 min measured 2026-09-18) and the
   pocket covers only the panel — when the remainder cannot hold that, do not resume (the attempt
   burns at `WALL_BUDGET_EXCEEDED` mid-round); degrade to l3 and repair in the retained worktree.
   `in_rail_review: auto` resolves to `panel` whenever the QC panel seats are complete, and the station is sealed
   at intake: set `in_rail_review: single` before the first intake if you want one reviewer per repair round with
   the full panel only at terminal (an already-sealed campaign cannot be migrated in place; see BACKLOG).
   A campaign parked in `REVIEWING` with a bound git candidate is resumable (review-only; the
   changed-file cap does not apply). Inspect or resume with `node bin/autopilot.js campaign inspect|status|resume --campaign-id <id>`. An externally produced range is `node bin/autopilot.js engine review-candidate` (`docs/guide/review-candidate.md`). `max_changed_files` counts cumulative DISTINCT paths vs base (repairs
   included), so size it at the output paths plus headroom when `max_repair_generations >= 1`: a repair on
   already-counted paths still resumes at the cap (pre-spend blocks only above it), one that adds a path
   beyond it is refused, and admission warns `campaign_file_cap_no_first_pass_headroom` at cap <= paths. The final panel keeps one artifact per seat under
   `<git-common-dir>/autopilot/final-panel-seats/<campaign>/<station>-<binding>/seat-N.json`: a resume
   re-derives each stored verdict and re-qualifies the seat, so only faulted seats rerun. A seat that
   faults `FINAL_PANEL_SEAT_ATTEMPT_BUDGET` (3) times ends `attempt_budget_exhausted` — terminal, not transient.
   When the journal proves the campaign terminal the engine reaps its seat subtree (ledger unit
   `final_panel_seat_reap`, fail-open); `repo-residue-sweep.js` covers the rest. A `BOUNDARY_REJECTED`
   dispatch record carries `result_receipt_digest` (the boundary `dispatch_result_digest`) and the
   boundary receipt body carries `root_run_id` / `work_order_id`, so that campaign resumes to terminal
   success; one parked in `BOUNDARY_REJECTED` before v2.36.112 stays blocked (immutable, digest-bound
   rows) — rerun it.
9b. The rail runs the engine of the MAIN checkout at the sealed base; a candidate that changes the
    engine or a runner runs only inside the verify station's suites. A plan §5 "live proof" of such a
    change is first observable on the NEXT campaign after its merge — record it as "not producible
    this campaign" (`references/evidence-discipline.md` §38).
10. **Verification is yours**: check out the hand's commit in a scratch worktree on a temp branch
    (some suites die on a detached HEAD) and run every verify command there; `test -x` every test
    file the hand created (`bash file` masks a 100644 mode that the CI executable gate rejects); probe the reviewer's MUST-FIX claims by re-derivation
    (probe + mutation) before accepting or refuting; run a second-family `dispatch-review.sh`
    when the rail's seat returns `no_verdict` — on the FULL `git diff <base>..<head>` with no path
    filter (mirrors and docs included): a path-filtered diff makes an honest reviewer report
    "mirror not synced" / "BACKLOG not updated" as MUST-FIX (2026-09-17, two false 🟠).
11. Known rail limits (BACKLOG rows): `status task` has no writer. Fixed since
    2026-09-14: `--campaign-ledger` intake v2.36.42, reviewer `no_verdict` durable wait v2.36.43,
    final-panel seats via standing pins v2.36.46, pre-claim repo facts v2.36.48,
    durable-wait resume verified pre-claim + `scope_implementation_sha` bound v2.36.53,
    ledger rotation carry keeps journal append order v2.36.54,
    red verification takes the repair path v2.36.56,
    proof grammar parity + raw_log on rejected envelopes v2.36.57,
    blind-incompatible final-panel seat refused at intake v2.36.58.
    **After the merge**: run `record-integration.js` BEFORE reaping branches (accepted sha must be
    the checkout HEAD, source needs a live ref); do not edit the plan afterwards — even a Review-log
    line drifts the frozen source sha and every `session-mode set` is refused until routing is
    rolled back to a completed graph whose sources still match plus `mission-terminal-reconcile.js
    legacy` (2026-09-15). Then run `node scripts/check-plan-graduation.js --fix` — the plan
    graduates to `<plans_dir>/_archive/<YYYY>/<MM>/` (dated, from the stem's own date) once its slug
    lands in a released CHANGELOG section, its INDEX row flips `active` → the released version, and
    any BACKLOG row this campaign's plan now supersedes is deleted in the same pass.
    When the rail stops, degrade per the documented fallback
    (`session-mode.js set --level l3 --entry-level l5 --fallback precondition_failed --size <size> [--urgent] [--bug]`), repair on
    the mission branch in its retained worktree, merge on git evidence, and file the rail defect.

## Depth-0 hands off the main checkout while a round runs (`boundary_rejected: main checkout mutated`)

The commonest cause of `boundary_rejected: main checkout mutated` is not a second foreman or a fetch: it is
depth-0 itself committing (a README or log note, even on the feature branch) or checking out while
`engine implement-review` is mid-round. The rail fingerprints HEAD, branch, every ref except its own branch,
diff, config and index; any delta discards the round AFTER implementation (the candidate stays on the campaign
branch, no review ran). From launch to receipt make zero commits, checkouts or fetches in the main checkout; write
notes from a separate worktree or after the receipt. Recovery: `--resume` re-enters verify and review on the
committed candidate. Two launch traps from the same runs: take `--base` from the contract's `base_sha`, not from
`git rev-parse HEAD` after committing contract and seal (`campaign_binding_mismatch`); commit
`campaign.seal.json` and restore `.claude/session-start-sha` before launch (`campaign_repo_precondition_failed: dirty`).
Source: hangar sessions 2026-09-19 (own-commit case and a P4 recurrence). A separate, unexplained variant (the
reflog proves HEAD never moved) is tracked as a BACKLOG hypothesis (BL-0285 in `project/backlog/BACKLOG.md`, `project/backlog/main-checkout-mutated-with-no-head-movement.md`).

## Parallel units (measured 2026-09-18, v2.36.70: four rows, four kimi-code/k3 foremen, 44 min)

One `.git` holds one rail: `scripts/lib/main-checkout-boundary.sh` fingerprints every ref except the
rail's own, so a second foreman on the same checkout (worktrees included) is `main_checkout_mutated`
for the first. To run N file-disjoint units at once: one `git clone` per unit; one
`scripts/dispatch-foreman.sh --model kimi-code/k3` per clone (a non-Claude foreman has no session
marker, so it cannot drive `engine implement-review` — its hands go through `dispatch-hetero.sh`,
review through `dispatch-review.sh`, verdict at depth 0 from git); the tracked enforce governance
refuses a hand without a sealed contract, so each clone carries one clone-local "shadow" commit
that is never merged — land the hands' commits by cherry-pick. Briefs must list every file the
change reaches including schemas and validators (a strict `additionalProperties: false` schema
turned one unit into an escalation); unit names must be globally unique (the dispatch-run manifest
directory is shared). Fetch the hands' branches into the main checkout only after EVERY foreman has returned `rc=` (a fetch is a ref change, i.e. `main_checkout_mutated` for a still-running rail). After the merge, run the consumer sweep of `references/evidence-discipline.md` §37.
Full recipe, brief template and receipts: `evidence/2026-09-18-parallel-kimi-foremen/`.

**Foremen via hetero dispatch (measured 2026-09-19, v2.36.71: six units, 15 hand commits, ~3 h wall incl. two sweep-driven fixture rounds; spawn path updated off the Claude Agent tool).**
Same clone-per-unit shape, but depth-0 opens the foreman with `bash scripts/resolve-dispatch.sh --role foreman --emit-command --prompt-file <brief>` (resolver prints the command; caller runs it next) (the resolver prints the dispatch-hetero.sh command; the caller then runs it — `--emit-command` alone dispatches nothing) (工頭引擎由 resolver 解析、實作手走 `implementer_ladder: auto`), not a Claude `Agent` subagent and not `dispatch-foreman.sh`
(kimi-only). What the brief must then carry: the hand dispatch runs with the Bash tool's `run_in_background: true` (a 40-min
foreground call hits the tool timeout) waited on with `fleet watch` with `timeout_s` bound to the fleet task, started in the SAME turn,
and the foreman ends its turn — on any wake it checks `rc=` in the dispatch stderr, else waits once more via
`wait-dispatch-results.js --timeout 500`; every rail call is prefixed `env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID`
so the hand's suites cannot read the depth-0 marker; do not open that foreman as a Claude Agent brief (`Engine: sonnet` / `Role: worker`). Launch it with `bash scripts/resolve-dispatch.sh --role foreman --emit-command --prompt-file <brief>`;
`foreman-guard`'s 40-call cap is live. A brief may raise or lower that cap for one subagent with a `Bash-Cap: <n>` line in its first 10 lines, where `<n>` is an integer written as plain digits from 1 to 200. The depth-0 l5 marker never applies to the clones (`repo_root` mismatch → INACTIVE), which
is what lets hands run without a sealed campaign — and it also means the marker cannot be cleared through the l5 receipt path;
degrade it (`set --level l3 --entry-level l5 --fallback precondition_failed`) and clear. Engine units must add cases in NEW
suite files (not appended to a shared suite — three EOF appends = a certain cherry-pick conflict) and the brief's Verify must
include `test -x` on each new `*.test.sh` and every consumer suite of a changed output contract (evidence-discipline §39–41).
The clone-local "PARALLEL-RUN LOCAL ONLY … enforcement_mode shadow" commit is created by depth-0 and stated IN the brief; a foreman
correctly refuses a governance downgrade that arrives as a later message instead. A landing clone sets `git config core.hooksPath
.githooks`, otherwise the pre-push qc-gate is skipped (v2.36.99 shipped a literal `<id>` trailer this way) — fill the QC trailer's
review id from the review manifest, never a placeholder. The landing foreman runs one full combined `origin/develop..HEAD` review.
A red/orange finding blocks the merge of the candidate. The landing foreman does not stop: it lands the candidate plus its findings as text for depth 0 to adjudicate in a batch. Its candidate sha and all findings come back as text in the final message; depth 0 writes them to the registry, so the lane never Writes a report-style file. Refuting a finding is depth-0's job, done by re-derivation (ADR-0001), not the foreman's.
Receipts: `evidence/2026-09-19-parallel-sonnet-foremen/`, `evidence/2026-09-24-backlog-wave-1b/README.md`,
`evidence/2026-09-25-foreman-guard-roles/landing/`, `evidence/2026-09-26-hook-channel-probe/landing/`.

**Brief lines for the subagent budget gate (`hooks/subagent-budget.js`, default-on).** Every Agent dispatch in this recipe is counted per lane
from the subagent transcripts, so the brief carries the lane key and the role in its first lines: line 1 `Engine: <model>`, line 2 `Role: <role>`,
line 3 `Lane: <slug>` (letters, digits, `.`, `_`, `-`, up to 64; one slug per unit, reused by every relay and repair of that unit; for a reviewer also
`Role: reviewer`). When the model is fable or opus, a `Cost:` line (the exact text from `costLineFor` in `hooks/lib/brief-header-template.js`) is required within the first 6 lines; `dispatch-model-guard` denies a missing one even if the Engine header is marked `(intentional: …)`. Sonnet's Cost line is advisory and haiku has none. **`Lane:` is required**: a brief whose first line starts with `Engine:` and that has no valid `Lane:` in its first five lines
(and inherits none from the dispatching subagent or its ancestors) is denied, with or without a session-mode marker, and no owner panel card is
opened (it is a format problem; fix the brief or pass `Budget-Ack:`). Briefs not starting with `Engine:` (Explore etc.) fall back to the Agent
`description` and count only toward the session total. Defaults: the 5th
non-reviewer dispatch of a lane, a lane already past 300 subagent turns, or 400 subagent turns by the whole session in the last 60 minutes is
denied once and an owner panel card is opened. To continue on purpose, add `Budget-Ack: <reason, at least 8 characters>` within the brief's
first ten lines; the dispatch passes and a `budget-ack-<lane>-<n>` row lands in the decision ledger. Do not ack to get around a runaway lane:
the ceiling is the signal that the unit should be re-scoped, not re-run. Knobs: `subagent_budget.*` in `~/.autopilot/config.json`,
`AUTOPILOT_SUBAGENT_BUDGET_MODE=warn|off`. Report-cap: final report <=1200 chars; write details to a file and give its path.

## Measurement and deploy-acceptance units

A unit whose job is to run a measurement or to accept a deploy does not need a judging model in the loop. Run it as a fixed script: a
systemd unit or one shell entry point runs the whole measurement and writes a result table. A `test-runner`-role dispatch
(`scripts/resolve-dispatch.sh --role test-runner`, haiku) reads only that table and reports rc; depth-0 judges the table. Judgement steps that
need eyes (screenshots, A/B comparisons) go to a sonnet dispatch with the turn ceiling stated in the brief (`Lane:` line plus a sentence such
as "stop after 60 turns and report"), so the lane gate and the brief agree. Never let a sonnet subagent re-run a long measurement itself:
that is the shape (one lane re-dispatched about ten times) that the budget gate exists to stop.

## Degradation

`--solo` → fall back to the `/l3` inline engine. This is also the automatic
degradation when the foreman returns `precondition_failed`.
