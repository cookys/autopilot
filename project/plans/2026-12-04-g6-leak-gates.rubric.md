# Rubric — 2026-12-04-g6-leak-gates.md

> Source plan: project/plans/2026-12-04-g6-leak-gates.md

R1: Each of the six leak samples names a concrete blocking point (hook, script or fleet side) and a reverse probe whose input would really be blocked by that gate; no sample is covered only by a self-report.
R2: Verification re-derives facts independently (fleet task show, git show, status JSON) and adds no trust machinery (hash chain, ledger, attestation), per ADR-0001.
R3: The plan extends existing gates (pm-terminal-call-guard, pm-backlog-stop-gate, askpm-*, pm-ask) where they can carry the check, and every new file is justified; nothing duplicates an existing mechanism.
R4: The sandbox read-back method is safe and red-before-green: sandbox HOME, fake fleet binary, no real fleet or real Claude home directory, each gate shown allowing when off and blocking when on.
R5: Positive samples (close with child, cancel into live task, accept with all refs) are specified and must pass, and the false-positive and fail-open behaviour is stated.
R6: Scope and registration are complete: file list, scripts/CLAUDE.md, docs/scripts-inventory.md, hooks registration files, and the fleet-side items are separated from repo-side work with dates and task numbers.
R7: Phases are independently dispatchable to cheap seats, with explicit dependencies, sizes and runnable acceptance commands.
R8: Risks and unknowns (done_when ref field name, text-detection gaps, default-on rollout) are named with mitigations rather than guessed.
