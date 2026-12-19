# Hook gate classes

Source: PM ruling 01M99DS50K (point 6) on Fleet-Task 01M99CXKGN99Y35S3GXY9WWE0X; plan `project/plans/2026-12-08-hook-slim.md` sections 2 and 3.
Code: `hooks/lib/tri-state.js` (the three verdicts, the 60-second evidence rule, the hint queue) and the total gate in `hooks/stop-aggregator-lib.js`.

Two classes. "Unknown" means the fleet state the gate needs could not be read, or the read is older than 60 seconds.

| Class | On unknown | Where it can refuse |
|---|---|---|
| **action-guard** | deny (deny-on-unknown) | Only the one tool call it guards (PreToolUse). Never a Stop. |
| **reminder** | allow, and write one log row (allow-on-unknown) | Nowhere on Stop: it is hint-only there (advisory queue, handed over on the next prompt). |

Rule for every Stop member, whatever its class: an unknown state never holds a Stop. The aggregator turns a member block marked `stop_unknown`, a member timeout, and a block whose `evidence_at_ms` is older than 60 seconds into `unknown_allow` (one audit row in `stop-aggregator-audit.jsonl`). A block that cites a fresh read ends with `依據：<source> 產生於 HH:MM:SS（N 秒前）`.

## Gates

"Changed" names the hook-slim commit that brought the gate to this state. "C6" means the class is assigned here, the gate's own code was not touched in C1 to C5, and its reads move to the snapshot in C6.

| Gate | Event | Class | On unknown | Changed |
|---|---|---|---|---|
| `claude-home-read-guard` authorization (`fleet decision verify` for a card grant) | PreToolUse | action-guard | deny: an unreadable verification is not a grant. Explicit exception to "no hook contacts the hub" (PM ruling point 2) | unchanged; C5 only narrowed the path match |
| `lease-reclaim-guard` | PreToolUse | action-guard | deny: a reclaim record blocks the call (one `reclaim-guard.jsonl` row per would-be reclaim; `AUTOPILOT_LEASE_RECLAIM_GUARD=warn` records it as context instead and `=off` disables) — only an explicit `warn`/`off` relaxes this action-guard, unset and any unknown value keep the deny; the P0 exemption needs a readable `task show`, so an unreadable one keeps the deny. Never a Stop | unchanged: default deny (was: PM ruling point 6 "stays deny"); warn stays available by env |
| `pm-terminal-call-guard` show checks (cancel target exists and is not terminal) | PreToolUse | action-guard | deny that one call (`狀態未知`) | unchanged in C4; the accept done_when ref check was removed (Fleet-Task 01MA7Q5280E081C83MCY7SBA7E) |
| `pm-terminal-call-guard` id prefix lookup | PreToolUse | action-guard | deny that one call (`狀態未知`, audited as `prefix-unknown`) when the local cached id list is absent/stale/truncated/unreadable or the prefix cannot be uniquely resolved; starts no hub reads for short ids; never blocks Stop | C4 |
| `pm-terminal-call-guard` successor flag / MCP field | PreToolUse | action-guard | upper-case it and require the full 26 characters; a short or non-id value refuses that one call and is not prefix-resolved. It is then compared with the cancelled task's resolved full id, and `task show` checks that it exists and is not terminal. Never a Stop | C4 follow-up |
| `class-close-guard` (class-escalation close check; formerly inside `close-dangling-guard`) | PreToolUse | action-guard | deny that one close when the target is not a literal 26-character id, or its `task show` is missing from the local read cache (peek only, no hub read); the message names the retry (full 26-character id). Never a Stop. An unrelated internal error still fail-opens | C4 follow-up (deny-on-unknown for an unresolved close) |
| `waiting-typed-guard` | PreToolUse | action-guard | judges the command text only; no fleet read | not touched |
| `lane-rule-landing-guard` | PreToolUse | action-guard | not changed in C1 to C5 | C6 |
| `pm-intake-c` | PreToolUse | action-guard | not changed in C1 to C5 | C6 |
| `decision-recall-guard` | PreToolUse | action-guard | not changed in C1 to C5 (card reads: checked against ruling point 2 in C6) | C6 |
| `decision-gate-guard` | PreToolUse | action-guard | not changed in C1 to C5 | C6 |
| `dispatch-model-guard` | PreToolUse | action-guard | not changed in C1 to C5 | C6 |
| `subagent-budget` | PreToolUse | reminder (advises, counts) | not changed in C1 to C5 | C6 |
| `fleet-send-work-order-guard`, `depth0-delegate-gate`, `no-op-rerun-guard`, `patrol-retire-guard`, `foreman-guard`, `cn-cli-outbound-guard` | PreToolUse | action-guard | judge the call itself or local files; not changed in C1 to C5 | not touched |
| `pm-p0-stop-gate` (P0 gate) | Stop | reminder | allow and log `unknown_allow`; a stalled P0 is a hint, never a block | C2 |
| `pm-backlog-stop-gate` (acceptance backlog, wait_untyped, open asks) | Stop | reminder | allow and log `unknown_allow`; RED items are a hint (wake turn) or a systemMessage (operator turn), never a block | C2 |
| `subagent-refill` (child start/end report + opt-in `subagent-refill-hint`) | SubagentStop, dispatch PreToolUse, SubagentStart | reminder (refill hint opt-in) | no longer on Stop, UserPromptSubmit or PostToolUse; child start/end outbox reporting and Fleet-Task registration stay default-on (Tier A, local files only); refill calculation, advisory hint queuing, and PreToolUse refill/pressure-stop delivery are default-off behind opt-in sub-stem `subagent-refill-hint` (`hooks.subagent-refill-hint` / `AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT=1`); when enabled, an unreadable console writes one audit line and no hint | C3 + subagent-refill-hint opt-in |
| `stop-aggregator` total gate | Stop | (rule above) | member unknown, member timeout, stale or missing required evidence: allow and log | C2 |
| `native-msg-record`, `operator-quote-source-guard` | Stop | local-state (transcript) | their own `stop_unknown` (oversized transcript line) is allowed and logged by the aggregator; a timeout is logged as `unknown` with a patrol notice, as before | C2 (aggregator rule) |
| `pm-intake-b` | Stop | local-state (transcript) | its `stop_unknown` (transcript unreadable) is allowed and logged by the aggregator | C2 (aggregator rule) |
| `owner-question-guard`, `fleet-stop`, `context-land-gate`, `inbox-drain-gate` | Stop | reminder for their fleet-derived parts | timeout or `stop_unknown`: allowed and logged by the aggregator. Their blocks do not carry `evidence_at_ms` yet, so a block built on a fleet read is not yet checked for age | C2 (aggregator rule); evidence in C6 |
| `askpm-remind`, `per-turn-gate` | Stop | local-state | no fleet read; timeout allowed and logged | C2 (aggregator rule) |

## Retired

- `close-dangling-guard` (a done close whose text says 建議 / 下一步 / 後續 needs a follow-up task): retired in C4, file and registration removed (PM ruling point 5). The same wording check on `accept` in `pm-terminal-call-guard` went with it.
- The terminal guard's format rules (26-character id, mandatory `殘餘:` line and its one-destination rules): removed in C4 (PM ruling point 7).
- `pm-terminal-call-guard`, `class-close-guard` and `decision-recall-guard`: retired 2026-12-20, files and registrations removed (hangar block audit 2026-12-02..19: 304 + 34 + 58 false blocks, no real catch; PM ruling 「沒用的就刪掉」). The rows above that named them describe hooks that no longer exist; the class table itself is unchanged. The escalated-close class check still exists as `scripts/class-escalation.js` `close-check`, and the already-answered check still exists as `scripts/lib/decision-recall.js` behind `open-decision.js open`.
