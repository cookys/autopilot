# scripts/ - directory rules (Claude Code)

Loaded when a session reads or edits a file under `scripts/`. Root `CLAUDE.md` keeps one-line versions of the rules that cause damage when missed; this file holds the full text.

## Scripts inventory (prefer over LLM judgment)

- `foreman-output-check.js`: validate JSON.

- `clone-pool.js`: acquire a safely reusable clone or create an overflow clone; see its header and `clone-pool.test.js`.
- `gate-count-host.sh`: courier daily aggregate gate counts to the PM seat (contract in script header).
- `seat-cap-observe.js`: counts from the seat-cap observe-only log (`--since <ISO>`, `--file <path>`); counts only. Contract in script header.
- `lib/exam-key-proxy.js`, `lib/exam-sandbox.js`, `lib/exam-material.js`, `lib/exam-material-paths.example.json`: host exam key proxy, sandbox bridge and shared sealed-sandbox rules; the exam-material path gate (brief names a registered material path + cloud engine: stop before send; list lives outside this repo, missing list = no check) and its fake-path example; contracts in the script headers.
- `offload-intake.js`: build-host dispatch and gate intake adapter; contract in script header.
- `land-fields-check.js`: first-parent merges vs `[land]` lines; `--apply` backfills.
- `lib/land-writeback.js`.

`scripts/` ships deterministic tooling. **Before hand-coding any mechanical step, check whether a script already covers it.** Grouped name list: [`docs/dev/scripts-index.md`](../docs/dev/scripts-index.md) (grep it for a name). Descriptions (purpose, when to call, contract pointer): [`docs/scripts-inventory.md`](../docs/scripts-inventory.md). Read an unfamiliar script's header comment before running it. 

Group index (all names live in the index file): Dispatch rails; Routing & config resolution; Capacity advice; Worktree & branch lifecycle; Mission, campaign & session state; Session efficiency; Engine capability & qualification; Execution profiles; Root-scan guard; Diff scanning & anti-gaming; Verification & review synthesis; Task tree & risk; Single home; Sync, drift & release gates; Setup & install; Skills tooling, evals & measurement; Shared JSON & store primitives; Review family gate; Transcript data class; Line-status observation; PM, seat & operator-card tooling; Test helpers.

**A script existing is not evidence it is running.** An age threshold left at `0`, a hook never installed, a scanner keyed on an id the residue did not carry: built, tested, documented, and doing nothing. When a script is supposed to protect something, check that it actually fires. Same family: a module with zero callers, a suite that passes with the gate deleted, a green test writing fixture rows into the real store. Read [`references/evidence-discipline.md`](../references/evidence-discipline.md) before recording anything as verified.

**Rule - negative control**: any new or modified check (gate, hook, scan, admission check) ships with a negative control, a deliberately broken case that must be blocked and is shown red before green ([evidence-discipline section 58](../references/evidence-discipline.md)).

**Heavy commands**: vitest, bats, cargo test, cargo build and the like run as `heavy-run [-m 2G] -- <cmd>` (hangar `bin/heavy-run`: own systemd user scope, MemoryMax 2G, swap 0, low CPU/IO weight, nice; exit code passes through). A bare run can OOM the whole tmux scope and kill a fleet seat. If `command -v heavy-run` is empty, ask the hangar lane; never clone hangar.

## When adding a new script

If you replace an LLM-judgment step with a script, **wire it in**:
1. The reference doc (`skills/quality-pipeline/references/*.md` or equivalent): what it does and when to call it.
2. The relevant `SKILL.md`: a row in its "Available Scripts" table (if it has one) or an inline reference.
3. [`docs/scripts-inventory.md`](../docs/scripts-inventory.md): one row (what it does, when to call it, pointer to its contract).
4. [`docs/dev/scripts-index.md`](../docs/dev/scripts-index.md): add the basename to its group, or the path from `scripts/` (e.g. `lib/tree.js`, `scripts/tree.js`) when another script shares that basename. `check-claude-md-inventory.js` enforces that every shipped script is named in this file or the index.

Without all four the script is dead code. Discovery is not the whole job: a script wired in but switched off is dead code that looks alive.

**Row shape rule**: each row is an index entry (purpose, call condition, canonical pointer). Keep release history and incident detail in `CHANGELOG.md`, references, or script headers; `check-claude-md-inventory.js` enforces line and byte caps.

### Language choice (sh vs js vs py)

No "everything must be JS" mandate; pick per script:

| Script touches... | Use | Why |
|---|---|---|
| JSON parsing/mutation, file-locking, panel synthesis, or **runs inside a dep-minimal sandbox** (agy `-p`, headless dispatch) | **Node (`.js`)**, built-ins only, Node >= 20.10 | agy/restricted sandboxes do not guarantee `jq`/`python3`; Node is first-class on all four target platforms. |
| Pure git-artifact glue, a dev-time gate that **never runs in the agy sandbox** | **Bash (`.sh`)** | Porting it is churn with zero portability payoff. |
| A standalone always-on service off every agent's runtime path (e.g. `task-width-ingest.py`) | whatever fits | Not sandbox-constrained. |

Rule of thumb: **if it parses JSON or could run under agy, write it in Node; otherwise shell is fine.** For anything new with structured output, prefer Node.

## Hooks testing

- **Hooks runtime smoke test**: `CLAUDE_PLUGIN_ROOT=$(pwd) node hooks/intent-capture.js < /dev/null` should write to `~/.autopilot/intent/` without throwing.
- `node scripts/fleet-tools-regress.js` checks fleet upload, fetch, and watch registration/cancellation. It is intended for hangar's updater to call after a harness update.
- `node scripts/m6-autoplan.js` (`plan` / `receipt`, config `scripts/lib/m6-autoplan-config.json`): foreman M6 auto-plan and receipt helper for S-grade local-implementer fixes; contract in script header and `references/hetero-dispatch.md`.
