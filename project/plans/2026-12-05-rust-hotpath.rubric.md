# Rubric — 2026-12-05-rust-hotpath.md

> Source plan: project/plans/2026-12-05-rust-hotpath.md

R1: Each phase states a measurable per-category 100x bar (single-call latency, cpu_s/hour, max RSS, process count) with a concrete tool and command (hyperfine, cgroup CPUUsageNSec, /usr/bin/time -v, execsnoop) and a decision-diff-zero replay; no bar relies on self-report or on the 2 s sampler as proof.
R2: The plan never promises whole-machine 100x; every item dominated by fleet exec, git exec, transcript flush wait or test load is listed with its measured or stated floor and reason, and the approach for it (client crate, cache, batch, gix, CPUQuota) is named.
R3: Phase order follows evidence: S0 attribution first (who spawns the 795 fleet-cli), quick wins without Rust, then Stop fan-out as ONE Rust process, with no phase that only swaps a launcher while still spawning node.
R4: Every phase ends with deleting the old node path in the same acceptance day plus a lint that blocks new node hot paths; the DELETE list names files with file:line grounds and a stated condition; no compatibility shim or dual system remains.
R5: The watcher design answers the three operator points (one host-wide watcher, autostart only when someone watches, event-driven ticks), lists every remaining polling item with a reason it cannot be event-driven, and does not redo fleet's Rust work or exec the fleet CLI.
R6: Already-shipped fixes (73829a4f7, 46a395d36) are not redone; the plan is consistent with the repo rules (reverse test per new check, sandbox HOME, heavy-run, public repo has no private values, live pinned sha with canary and rollback).
R7: Phases are independently dispatchable to cheap seats with dates, dependencies, sizes and runnable acceptance commands; fleet task numbers are placeholders to be opened before work, and open questions for the Board are stated with a recommendation.
R8: Risks and unknowns (fail-open of the single binary, matcher drift from hooks.json, fleet crate timing, gix worktree differences, replay fixtures missing blocking cases) are named with mitigations rather than guessed.
