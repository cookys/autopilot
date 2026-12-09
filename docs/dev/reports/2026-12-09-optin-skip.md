# Opt-In Skip at Dispatch Layer — Audit & Benchmark Report (2026-12-09)

Lane: `hook-unhobble-p1` | Fleet-Task: `01M9CSAF6279ZTHGX730NZYYMB`

## 1. Root Cause & Opt-In Stem Audit

`hooks/opt-in-manifest.json` declares **18** `opt_in` stems (default-off) plus **1** `opt_in_sub_stems` entry (`pm-dispatch-plan-guard` hosted inside default-on `fleet-send-work-order-guard`).

Before this change, **4 of the 18** opt-in stems were NOT gated at the dispatch layer:

| # | Stem | Event(s) | Previous Dispatch & Gate Layer | After This Change |
|---|---|---|---|---|
| 1–7 | `branch-protection`, `exec-boundary`, `commit-secret-scan`, `large-file-warner`, `config-protection`, `mcp-health`, `orchestrator-edit-gate` | PreToolUse (`mcp-health` also PostToolUseFailure) | `opt-in-multiplexer.js` (own inline parser; missed `yes`/`on`/numeric `1`) | `opt-in-multiplexer.js` reuses `hooks/_shared/opt-in.js` directly |
| 8–11 | `accumulator`, `test-runner`, `design-quality`, `plan-gap-hint` | PostToolUse | `opt-in-multiplexer.js` (same) | `opt-in-multiplexer.js` reuses `hooks/_shared/opt-in.js` directly |
| 12–14 | `session-summary`, `check-console`, `batch-format` | Stop | `opt-in-multiplexer.js` (same) | `opt-in-multiplexer.js` reuses `hooks/_shared/opt-in.js` directly |
| 15 | **`pm-output-cap`** | PostToolUse (`Bash\|mcp__.*`) | Inside `pm-output-cap.js` after `post-tool-chain.js --parallel` loaded it in the executor (recording `guard-stats.jsonl` on every call — ~96k/14d) | Skipped in `hooks/post-tool-chain-lib.js` before executor/spawn via `hooks/_shared/opt-in.js`; stays in `post-tool-chain` when enabled so `mergeResults` preserves truncation + redaction |
| 16 | **`work-order-adopt`** | PostToolUse (`Bash\|mcp__fleet__task_progress`) | Direct `hooks/hooks.json` command; spawned a fresh Node process on every Bash/task_progress call before self-gating | Moved into `hooks/opt-in-multiplexer.js` (`EVENT_TABLE.PostToolUse`, `timeoutMs: 5000`); removed standalone `hooks/hooks.json` registration |
| 17 | **`fleet-stop`** | Stop | Inside `fleet-stop.js` after `stop-aggregator-lib.js` spawned it on every Stop | Skipped in `hooks/stop-aggregator-lib.js` before `runMember()` spawn |
| 18 | **`per-turn-gate`** | Stop, SubagentStop | Inside `per-turn-gate.js` (Stop via `stop-aggregator`; SubagentStop direct in `hooks/hooks.json`) | On **Stop**: skipped in `hooks/stop-aggregator-lib.js` when opt-in is off AND no `per_turn_gate.verifier` is configured AND no `<live>/per-turn-gate/<session>.gate.json` exists. On **SubagentStop**: documented exception (see §3). |
| sub | `pm-dispatch-plan-guard` (`opt_in_sub_stems`) | PreToolUse (`mcp__fleet__dispatch`) | Hosted inside default-on `fleet-send-work-order-guard.js` | Unchanged (`opt_in_sub_stems` is never treated as a top-level opt-in stem) |

## 2. General Dispatch-Layer Rule

1. **`hooks/_shared/opt-in.js`** is the single source of truth for opt-in evaluation:
   - Exports `isEnabled`, `isAffirmative`, `readUserConfig`, `loadOptInSet`, `isOptInStem`, `shouldSkipOptIn`, plus a CLI entrypoint (`node hooks/_shared/opt-in.js <stem>`, exit 0 = enabled, 1 = disabled).
   - Evaluates `AUTOPILOT_HOOK_<STEM_UPPER>` and `~/.autopilot/config.json` (`hooks.<stem>`, honoring `AUTOPILOT_CONFIG_FILE` and `env.HOME`), reading config once per chain dispatch.
2. **`hooks/opt-in-multiplexer.js`**: delegates opt-in stem checks directly to `hooks/_shared/opt-in.js` (keeping `defaultOn: true` opt-out semantics for `askpm-log`), and now hosts `work-order-adopt`.
3. **`hooks/post-tool-chain-lib.js`**: filters out any `opt_in` manifest stem that is not enabled in `runParallel` (`--pre` and `--parallel`, both executor-worker and `AUTOPILOT_HOOK_CHAIN=0` rollback modes) and `runChain` before loading/spawning.
4. **`hooks/stop-aggregator-lib.js`**: filters out disabled `opt_in` stems (`fleet-stop`, and unconfigured/unarmed `per-turn-gate`) before spawning member processes or recording stats.
5. **`hooks/fleet-hook-run.sh`**: checks the `opt_in` array of `hooks/opt-in-manifest.json` in pure POSIX `sh` (zero forks for default-on hooks; stops before `opt_in_sub_stems`). If the stem is in `opt_in`, invokes `node hooks/_shared/opt-in.js <stem>` with `</dev/null`; if disabled, exits 0 without spawning `fleet-hookq`, `fleet-hook`, or `node hooks/<stem>.js`.

## 3. Documented Exceptions

- **`per-turn-gate` on `SubagentStop` (direct `hooks/hooks.json` registration)**:
  - **Why it stays direct**: Under BL-0306 P2 (worker-bound arming), `SubagentStop` activates `per-turn-gate` whenever a valid `<live>/per-turn-gate/<session>.<agent_id>.gate.json` file exists, **even when the global `hooks.per-turn-gate` opt-in knob is off**. In addition, `opt-in-multiplexer.js` does not handle `SubagentStop` and does not forward Stop/SubagentStop `{"decision":"block"}` verdicts.
  - **Mitigation on `Stop`**: Inside `stop-aggregator-lib.js`, `per-turn-gate` IS skipped when opt-in is off, `per_turn_gate.verifier` is not configured, and no session gate file exists — preserving both worker-bound arming and the configured-verifier `reason: "off"` audit log contract while eliminating unconfigured Stop spawns.

## 4. Sandbox Latency Benchmark (Before vs After)

### Methodology

- **Environment**: isolated sandbox `HOME`, `TMPDIR`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `XDG_RUNTIME_DIR`, `AUTOPILOT_LIVE_DIR`, empty `~/.autopilot/config.json` (`{}`), all `AUTOPILOT_HOOK_*` unset, `FLEET_HOOK_OFF=1`, `AUTOPILOT_HOOKQ=0`, `AUTOPILOT_GUARD_STATS=off`, `AUTOPILOT_HOOK_LOG=off` (no real `~/.claude` or `~/.autopilot` read).
- **Workload**: synthetic `Bash` tool call (`git status`) against every matching registration in `hooks/hooks.json` for `PreToolUse` and `PostToolUse`.
- **Sampling**: 2 warmups + **20 measured iterations** each, before and after edits. Three views per event:
  - `sequential_all`: sum of wall time running every matching `hooks.json` registration sequentially (total hook work).
  - `parallel_all`: wall time launching all matching registrations concurrently (`Promise.all`, matching Claude Code parallel dispatch).
  - `chain_only`: `hooks/post-tool-chain.js` alone (`--pre` for PreToolUse, `--parallel` for PostToolUse).

### Results (ms, n = 20)

| Event & Scope | Registrations (Before → After) | Before Median | After Median | Delta Median | Before p95 | After p95 | Delta p95 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **PreToolUse(Bash)** `sequential_all` | 4 → 4 | 257.65 | 260.79 | +3.14 (+1.2%) | 271.55 | 267.87 | -3.68 (-1.4%) |
| **PreToolUse(Bash)** `parallel_all` | 4 → 4 | 149.12 | 149.03 | -0.09 (-0.1%) | 158.45 | 155.15 | -3.30 (-2.1%) |
| **PreToolUse(Bash)** `chain_only` (`--pre`) | 1 → 1 | 150.39 | 150.65 | +0.26 (+0.2%) | 157.77 | 157.30 | -0.47 (-0.3%) |
| **PostToolUse(Bash)** `sequential_all` | **6 → 5** | **320.47** | **252.36** | **-68.11 (-21.3%)** | **344.92** | **260.00** | **-84.92 (-24.6%)** |
| **PostToolUse(Bash)** `parallel_all` | **6 → 5** | 109.89 | 107.26 | -2.63 (-2.4%) | 118.29 | 111.80 | -6.49 (-5.5%) |
| **PostToolUse(Bash)** `chain_only` (`--parallel`) | 1 → 1 | 111.76 | 105.66 | -6.10 (-5.5%) | 115.07 | 112.68 | -2.39 (-2.1%) |

### Key Takeaways

- **PostToolUse total hook cost dropped by 68.1 ms median (-21.3%) and 84.9 ms p95 (-24.6%)** per Bash tool call because `work-order-adopt.js` no longer spawns a standalone Node process when disabled, and `pm-output-cap.js` is no longer loaded inside `post-tool-chain` (0 `guard-stats.jsonl` rows when off, saving ~6.1 ms median inside `post-tool-chain --parallel`).
- **PreToolUse stayed flat** (within ~1% measurement jitter), confirming zero overhead added to default-on PreToolUse guards by the pure-`sh` manifest check in `fleet-hook-run.sh` or the manifest check in `post-tool-chain-lib.js`.
