# wt-finalize wiring map — `scripts/dispatch-hetero.sh`

> Purpose: locate every worktree-creation site, detached-start, termination exit,
> closeout/marker write, and the residue-sweep apply entry that must route through the
> infra-repo contract — so A01/A02 can wire `wt-registry.sh` (H01) and `wt-finalize.sh` (H09)
> without re-reading the 12k-line rail. Contract: [`../briefs/lev/brief-wt-A.md`](../../tmp/briefs/lev/brief-wt-A.md)
> (§7.1 H01 registry, §7.2 H09 finalizer).
>
> Status: **A01/A02 pre-wiring inventory only.** The infra-repo CLIs are not merged yet; nothing
> here changes rail behavior. Each row names the contract subcommand to call
> (`create`/`activate`/`transfer`/`finish`/`release`/`retain`, or the finalizer
> `--trigger`/`--outcome`). All line numbers are against the current `develop` tip and must
> be re-verified when the rail moves.

## 1. Worktree creation (A01 — `create` then `activate`)

The rail plans a path (below) and then calls `git worktree add` (below). The registry
contract maps: **`create`** = publish the `creating` state + planned path (the pending
record), **`activate`** = write the real entity + Git identity (marker + gitfile) once the
add succeeds.

| Where | What | Contract to call |
|---|---|---|
| `dispatch-hetero.sh:8245` | default parent — `resolve-repo-placement.js` → `<main>/.claude/worktrees/hetero-<slug>` | `create` (planned path) |
| `dispatch-hetero.sh:8247-8248` | custom parent — `--worktree-parent` (set at `:4589`) re-bases the template onto `realpath($WORKTREE_PARENT)` | `create` (planned path) |
| `dispatch-hetero.sh:5854-5858` | seat / local-runner parent — `LOCAL_RUNNER=1` fills a 0700 per-user parent outside the checkout via `lib/local-sandbox-parent.js` | `create` (planned path) |
| `dispatch-hetero.sh:8255-8268` | `/tmp` parent — bwrap sandbox whose planned WT is nested in a repo; falls back to `${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}` via `lib/local-sandbox-parent.js:8257` | `create` (planned path) |
| `dispatch-hetero.sh:8451` | `worktree_intent_write` publishes the pending record; `WT_PENDING_RECORD` set at `:8457` | `create` (the single `creating`-state write) |
| `dispatch-hetero.sh:8513` | `git worktree add --orphan -b` — scratch orphan (no HEAD) | `activate` on success |
| `dispatch-hetero.sh:8545` | `git worktree add` (no `-b`) — `--reuse-branch` attach onto an existing branch | `activate` on success |
| `dispatch-hetero.sh:8567` | holder-detach then re-`git worktree add` — releases an owned retained checkout, never deletes it | `activate` on success |
| `dispatch-hetero.sh:8578` | `git worktree add -b` — the common path, new branch at `$BASE_SHA` | `activate` on success |
| `dispatch-hetero.sh:3919` | throwaway `git worktree add --detach` for the target pre-commit hook (mktemp, not a dispatch worktree) — **no** registry row; note only | n/a |
| `dispatch-hetero.sh:8192-8242` | `--reuse-worktree` retained path — validates an existing registered WT, `WORKTREE_REUSED=1`, **no** add | `activate` (re-read identity only) |

Marker + identity published right after the add (the "real entity"): lock fd `:8633-8636`,
branch ledger row `:8647-8649`, `.autopilot-worktree` schema-2 marker `:8657-8682`, gitfile
record `:8696`. This block is where **`activate`** (write real entity + Git identity) belongs.

## 2. Detached child start (A01 — `transfer`)

| Where | What | Contract to call |
|---|---|---|
| `dispatch-hetero.sh:7733-7751` | detach preclaim — `DISPATCH_DETACH` gate; reads preclaim `generation`/`nonce` | pre-`transfer` (preclaim) |
| `dispatch-hetero.sh:12384` | child sets `IN_DETACHED_CHILD=1` after sourcing the state file | post-`transfer` |
| `dispatch-hetero.sh:12401-12408` | child acquires the claim (`--generation/--nonce/--pid/--git-ref`) | `transfer` (atomic hand to detached child) |
| `dispatch-hetero.sh:12584` | `setsid bash -c '... detached_main'` — parent launches child, lifetime flock preserved over POSIX fd 9 | `transfer` |
| `dispatch-hetero.sh:12586` | `setsid` launch, no lock-fd form | `transfer` |
| `dispatch-hetero.sh:12576-12577` | parent sets `_CONT_WO_PARENT_TRANSFERRED=1`, disarms its own closeout so it does not double-finish | `transfer` (parent releases claim) |

The parent **must not** delete on its own exit after `transfer` — that is the A01 red line
("父程序不代刪").

## 3. Termination exits (A02 — finalizer `--trigger`/`--outcome`)

Every terminal outcome lands in `OUTCOME_STATUS` (`classify_outcome`, ending `:12268`), is
retention-stamped at `:12243-12251`, then runs `dispatch_residue_closeout`. The finalizer is
the single place that decides remove vs retain. Owner exits use `--trigger owner-exit`; the
late reaper uses `--trigger timer`.

| Exit | Where set | Outcome kept | Finalizer call |
|---|---|---|---|
| normal committed | `:12013` | rc 0, commit kept | `--trigger owner-exit --outcome success --original-exit-code 0` |
| verify_timeout | `:11992` | rc 0, work landed, tree clean (env fact, not a verdict) | `--trigger owner-exit --outcome success` (original rc 0) |
| verify_failed | `:12003` | rc 3, commit kept | `--trigger owner-exit --outcome failure` |
| failure (engine) | `:11962`, `:12051`, `:12072`, `:12131`, `:12165`, `:12226` | rc 1, worktree kept | `--trigger owner-exit --outcome failure` |
| dirty | `:11947`, `:12045` | worktree kept, **no archive/remove** | `--trigger owner-exit --outcome retained --retain-reason dirty` (→ rc 10) |
| no-op | `:12083`, `:12101` | rc 0, no commit | `--trigger owner-exit --outcome success` |
| question_suspected | `:12112` | worktree kept, session unknown | `--trigger owner-exit --outcome retained --retain-reason needs_owner` (→ rc 11) |
| boundary (main_checkout_mutated) | `:11901`, `:11905`, `:11939`, `:11974`, `:12027`; reason stamp `:12245-12246` | worktree kept | `--trigger owner-exit --outcome retained --retain-reason main_checkout_mutated` |
| secret_in_diff | `:11879`, `:11931`, `:12033` | worktree kept | `--trigger owner-exit --outcome retained --retain-reason secret_in_diff` |
| scope_violation | `:12039` | worktree kept | `--trigger owner-exit --outcome retained --retain-reason scope_violation` |
| explicit keep | `KEEP=1` at `:4642`; lease in marker `:8673-8678`; closeout `--keep/--lease-until` `:1484-1487` | retained until lease | `--trigger owner-exit --outcome retained --retain-reason <r> --retain-until <epoch>` (→ rc 10) |
| detach forced keep | committed in detached child → `detach_keep` at `:12248`; closeout `--detach-keep` `:1472` | retained (child reaps) | `--trigger owner-exit --outcome retained --retain-reason detach_keep` |
| reap_failed | committed inline → `reap_failed` at `:12248` | retained | `--trigger owner-exit --outcome retained --retain-reason reap_failed` |
| TERM | trap `:8886` → `abort_dispatch` → `exit 2` (`:8883`); detach-mode `:12567` → `record_interrupted_worktree` + `exit 143` | worktree kept | `--trigger owner-exit --outcome signal --original-exit-code <rc>` (→ rc 11) |
| INT | trap `:8885`; detach-mode `:12566` | worktree kept | `--trigger owner-exit --outcome signal --original-exit-code <rc>` |
| HUP | **no trap today** (`grep -c HUP` = 0) — a gap A02 must add | — | `--trigger owner-exit --outcome signal` |

Retention reason stamping (the lease the reaper reads): `_wt_record_retention` at
`dispatch-hetero.sh:12250`, reason computed `:12243-12249`. Signal records:
`record_interrupted_worktree` `:8818-8827` (appends `dispatch-aborts.jsonl` at `:8824`).
`abort_dispatch` body `:8829-8884`.

## 4. Closeout and marker write points (A02 — keep, do not duplicate)

| Where | What |
|---|---|
| `dispatch-hetero.sh:1449-1514` | `dispatch_residue_closeout` — the single closeout; calls `lib/dispatch-residue.js closeout` at `:1492-1496` and launches the end-sweep reaper at `:1508-1509` |
| `dispatch-hetero.sh:8596` | `DISPATCH_CLOSEOUT_ARMED=1` (armed the moment the WT exists) |
| `dispatch-hetero.sh:1519` | closeout from `cleanup()` (EXIT trap `:1556`) |
| `dispatch-hetero.sh:12436` | closeout from the detached child's EXIT path |
| `dispatch-hetero.sh:12562` | `declare -f ... dispatch_residue_closeout` serialized into the child state file |
| `dispatch-hetero.sh:12744` | closeout on the top-level inline path |
| `dispatch-hetero.sh:8657-8682` | `.autopilot-worktree` schema-2 marker write (retention lease `:8673-8678`) |
| `dispatch-hetero.sh:8633-8636` | lifetime lock (`flock`) acquired before the marker is published |
| `dispatch-hetero.sh:8226` | marker re-read on the `--reuse-worktree` path |

`dispatch_residue_closeout` is where A02 hooks the finalizer `--mode apply` for the owner
exits and keeps the marker/lease as the registry's `retain` record. The closeout's
`--keep/--detach-keep/--reuse/--dirty` extras (`:1472-1488`) are the existing signals the
finalizer must preserve as `--outcome retained` + retain metadata.

## 5. Residue-sweep apply entry that bypasses the safety transaction (A02 — route through the finalizer)

`scripts/repo-residue-sweep.js` removes worktrees directly, without the H09 owner-handoff /
archive / conditional-ref-delete transaction. A02 must make the **finalizer** the single
apply entry and route this path through it.

| Where | What | Action |
|---|---|---|
| `repo-residue-sweep.js:1299-1312` | `removeMarkerWorktree` — `flock` on the lifetime lock then `git worktree remove --force` (`:1305`); the direct apply that skips the safety transaction | route through `wt-finalize.sh --mode apply` |
| `repo-residue-sweep.js:1336+` | `runAuto` drives the auto reap (called from the SessionStart hook `hooks/residue-auto-reap.js` and from dispatch closeout `dispatch-hetero.sh:1508`) | finalizer `--trigger timer` |
| `repo-residue-sweep.js:1172`, `:1176-1181` | `cmdRemove` / `cmdRemoveSafe` (archive-pin then remove) used by the needs-human listing | finalizer apply for the removed case |
| `repo-residue-sweep.js:1245`, `:1266` | branch `-D` and archive-ref `-d` (conditional ref delete) | finalizer `conditional-ref-delete` capability |

The end-sweep launched from dispatch (`dispatch-hetero.sh:1508-1509`, `reap --auto --yes`)
is the timer path: it must become `wt-finalize.sh --trigger timer --mode apply`, not a
direct `worktree remove --force`.

## Out of scope / deferred

- No rail behavior change this round: `dispatch-hetero.sh` and `repo-residue-sweep.js` are
  left untouched. The infra-repo CLIs (`wt-registry.sh`, `wt-finalize.sh`) are not merged; the
  fixtures in `hooks/tests/fixtures/` are stand-ins only.
- H04, R6-B (the R6-confirmed WT creation function) are not present; `create`/`activate`
  sites above are the *planned* call points, not live calls.
