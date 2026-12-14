# Node hooks 處置盤點

本表供「控制主機 hook CPU 降到 10 分鐘 10 秒以下」使用（PM 單 01M9V94HT5）。每列是一個執行單元；同名多事件合列，聚合器與成員分列。五支另案改 Rust 的 hook 除外；fleet-hook-run.sh 的 Rust 優先路徑不列。空 matcher 標為（空）。

| 名稱 | 事件及 matcher | 一句功能 | 預設 | 建議處置 | 一句理由及依據 |
| --- | --- | --- | --- | --- | --- |
| accumulator | PostToolUse：Write\|Edit | Accumulates edited JS/TS file paths to /tmp/claude-edited-{sessionId}.txt. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/accumulator.js:3）。 |
| advisory-relay | UserPromptSubmit：（空） | Drains this session's group-S advisory queue (written by cost-tracker, | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/advisory-relay.js:3）。 |
| agent-dispatch-shed | PreToolUse：Task\|Agent\|mcp__fleet__dispatch | A native Agent/Task subagent runs on the model the caller passed; nothing on | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/agent-dispatch-shed.js:3）。 |
| agent-usage-close | PostToolUse：Agent\|Task；PostToolUseFailure：Agent\|Task | PostToolUse Agent/Task: append the closing dispatch_usage row for the same run_id. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/agent-usage-close.js:1）。 |
| ask-decision | PreToolUse：AskUserQuestion\|EnterPlanMode\|ExitPlanMode | plan R5.8). Depth-0 asking the owner a question adds an entry to the scope's 'decision/2' file (the open-questions block of | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/ask-decision.js:3）。 |
| askpm-log | Stop：（空） | An injected prompt appends a turn marker instead of an ask. Stop appends the first | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/askpm-log.js:2）。 |
| askpm-remind | Stop：（空） | With PM gate (hooks/_shared/pm-console.js) and opt-in 'askpm-remind' on: | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/askpm-remind.js:2）。 |
| audit-log | PostToolUse：.* | Logs bash commands to ~/.claude/bash-commands.log with auto secret redaction. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/audit-log.js:3）。 |
| awaiting-owner | SessionEnd：（空）；Stop：（空）；StopFailure：（空）；SubagentStart：（空）；SubagentStop：（空）；PermissionRequest：（空）；Notification：（空） | SubagentStop / SessionEnd. Default-on (mods P1W W1e). Maintains <live>/attention/<sid>.json while Claude Code | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/awaiting-owner.js:3）。 |
| bash-workdir-prefix | PreToolUse：Bash | The Bash tool resets cwd to the session's primary dir after every call, so a seat that works in | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/bash-workdir-prefix.js:3）。 |
| batch-format | Stop：（空） | Batch formats (Prettier) and typechecks (tsc) all JS/TS files edited this session. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/batch-format.js:3）。 |
| bg-quiet-sweep | UserPromptSubmit：（空）；Stop：（空） | - For each <id>.ok: cancel its fleet watch (FLEET_BIN honoured, 500ms total budget for all cancels (R8), | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/bg-quiet-sweep.js:5）。 |
| branch-protection | PreToolUse：Bash | Blocks force push and direct commits on protected branches. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/branch-protection.js:3）。 |
| check-console | Stop：（空） | Scans modified JS/TS files for console.log statements. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/check-console.js:3）。 |
| claude-home-read-guard | PreToolUse：Read\|Grep\|Glob\|Bash\|Edit\|Write\|MultiEdit\|NotebookEdit | PreToolUse Claude default-config boundary. Card exceptions (never enabled by default): | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/claude-home-read-guard.js:3）。 |
| cn-cli-outbound-guard | PreToolUse：Bash | A Bash command that starts a cloud Chinese-provider CLI (kimi, qwen, qodercli, deepseek, ...; the family | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/cn-cli-outbound-guard.js:3）。 |
| commit-secret-scan | PreToolUse：Bash | Scans staged content for secrets. Hard blocks commit if found. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/commit-secret-scan.js:3）。 |
| config-protection | PreToolUse：Write\|Edit | Blocks modifications to linter/formatter config files. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/config-protection.js:3）。 |
| context-budget | PostToolUse：.* | Measures the REAL context size (last assistant 'message.usage' in the | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/context-budget.js:3）。 |
| context-land-gate | Stop：（空） | hooks/context-budget.js records the first T2 / T3 land-checklist fire per tier in the per-session | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/context-land-gate.js:3）。 |
| cost-tracker | Stop：（空） | Logs per-session token usage + estimated cost to $AUTOPILOT_COSTS_FILE, else <XDG_STATE_HOME or ~/.local/state>/autopilot/costs/<profile>.jsonl (profile = 'default' without | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/cost-tracker.js:3）。 |
| decision-unbound-stop | Stop：（空） | (default-on, inert until config 'decision_unbound_stop' is true or AUTOPILOT_DECISION_UNBOUND_STOP=1) | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/decision-unbound-stop.js:3）。 |
| design-quality | PostToolUse：Write\|Edit | Warns when frontend edits show signs of generic template UI. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/design-quality.js:3）。 |
| dirty-protected-paths | Stop：（空） | Turn-end REMINDER that uncommitted work is piling up under the project's protected paths. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/dirty-protected-paths.js:3）。 |
| dispatch-model-guard | PreToolUse：Task\|Agent\|mcp__fleet__dispatch | Intercepts subagent dispatch. Default mode 'remind' (v2.36.9; was 'ask'): when the | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/dispatch-model-guard.js:3）。 |
| exec-boundary | PreToolUse：Bash | Non-LLM execution-boundary deny gate (four-layer Kernel rule K2, | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/exec-boundary.js:3）。 |
| failure-escalation | PostToolUse：.* | Tracks consecutive Bash failures and injects escalating behavioral requirements. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/failure-escalation.js:3）。 |
| fleet-dispatch-class | PreToolUse：mcp__fleet__dispatch | Stamps optional 'class' (plan-review / code-review / implement / chat / review / summary / inventory / test-gen / subagent / author) onto | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/fleet-dispatch-class.js:3）。 |
| fleet-send-work-order-guard | PreToolUse：mcp__fleet__send\|mcp__fleet__reply\|mcp__fleet__dispatch\|mcp__fleet__task_comment | mcp__fleet__dispatch for PM plan-first guard). | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/fleet-send-work-order-guard.js:3）。 |
| fleet-stop | Stop：（空） | task_result / blocked gets sent back. Default OFF: does nothing until 'hooks.fleet-stop' is enabled | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/fleet-stop.js:5）。 |
| foreman-guard | PreToolUse：Bash\|Monitor | Runtime enforcement of ironlaw #6 (docs/dev/ironlaw-to-gate-map.md) for the actor it | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/foreman-guard.js:3）。 |
| inbox-drain-gate | Stop：（空） | Before the turn ends, checks the PM seat's inbox via scripts/lib/pm-inbox-adapter.js. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/inbox-drain-gate.js:3）。 |
| intent-capture | PostToolUse：.* | Writes rolling "last intent" sibling file (not in transcript → survives | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/intent-capture.js:3）。 |
| lane-misroute-guard | UserPromptSubmit：（空） | A fleet dispatch arrives as a '<channel ... kind="dispatch">' block in the | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/lane-misroute-guard.js:3）。 |
| lane-rule-landing-guard | PreToolUse：Write\|Edit | Blocks a PM memory file that holds an operator long-term rule for a lane unless it is re-derivably landed: | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/lane-rule-landing-guard.js:3）。 |
| large-file-warner | PreToolUse：Read | Warns at 500KB, hard blocks at 2MB. Bypasses if offset/limit specified. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/large-file-warner.js:3）。 |
| lease-progress-emit | PreToolUse：.*；PostToolUse：Bash；PostToolUseFailure：Bash；SubagentStart：（空） | Lease plan L3 (Claude subagent side): a successful 'git commit' or a finished test command is verifiable progress. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/lease-progress-emit.js:5）。 |
| lease-reclaim-guard | PreToolUse：.* | Lease plan L3: a courier patrol that reclaims a worker with no progress writes | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/lease-reclaim-guard.js:5）。 |
| log-error | PostToolUse：.* | Detects error keywords in tool output and appends to ~/.claude/error-log.md. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/log-error.js:3）。 |
| mcp-health | PreToolUse：mcp__.*；PostToolUseFailure：mcp__.* | Health tracking for MCP servers with exponential backoff. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/mcp-health.js:3）。 |
| native-msg-flush | PostToolUse：mcp__fleet__.* | if (Date.now() - stat.mtimeMs < 60000) { | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/native-msg-flush.js:22）。 |
| native-msg-record | PostToolUse：SendMessage；Stop：（空） | Only requests that ask for a credential, key, scope, permission rule or approval count; a bare | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/native-msg-record.js:1）。 |
| operator-quote-source-guard | PreToolUse：mcp__fleet__send\|mcp__fleet__reply\|mcp__fleet__dispatch\|mcp__fleet__task_comment；Stop：（空） | A message that quotes or paraphrases the operator ("操作員原話", "操作員說", "operator said", or an operator | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/operator-quote-source-guard.js:3）。 |
| opt-in-multiplexer | UserPromptSubmit：（空）；PreToolUse：.*；PostToolUse：.*；PostToolUseFailure：.*；Stop：（空） | stdin: original hook JSON payload | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/opt-in-multiplexer.js:13）。 |
| orchestrator-edit-gate | PreToolUse：Edit\|Write\|NotebookEdit | A1 of the depth-0 economics plan: in /l4 /l5 /l6 sessions (marker set by | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/orchestrator-edit-gate.js:3）。 |
| owner-question-guard | Stop：（空） | Shared rules: hooks/lib/owner-question-rules.js. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/owner-question-guard.js:3）。 |
| past-reference-recall | UserPromptSubmit：（空） | When the operator's prompt refers to something said before, inject the top | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/past-reference-recall.js:3）。 |
| patrol-retire-guard | PreToolUse：Bash\|CronDelete | (default-on, inert until config 'patrol_retire_guard' is true or AUTOPILOT_PATROL_RETIRE_GUARD=1) | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/patrol-retire-guard.js:3）。 |
| per-turn-gate | Stop：（空）；SubagentStop：（空） | At the end of every turn it runs a project-supplied verifier and, when the verifier reports a | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/per-turn-gate.js:5）。 |
| pii-read-guard | PreToolUse：Read\|Grep | function blocking(counts) { | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pii-read-guard.js:24）。 |
| plan-gap-hint | PostToolUse：Bash | On 'git ... commit' (excluding '--dry-run'), runs scripts/plan-gap-hint.js | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/plan-gap-hint.js:5）。 |
| plan-receipt | PostToolUse：mcp__fleet__task_accept | After a successful accept of a task whose title or body carries a | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/plan-receipt.js:5）。 |
| pm-backlog-stop-gate | Stop：（空） | 'backlog', last member of hooks/stop-aggregator-lib.js. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-backlog-stop-gate.js:4）。 |
| pm-dispatch-plan-guard | PreToolUse：mcp__fleet__send\|mcp__fleet__reply\|mcp__fleet__dispatch\|mcp__fleet__task_comment | fleet-send-work-order-guard — PreToolUse, matcher mcp__fleet__send (and | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/fleet-send-work-order-guard.js:1）。 |
| pm-intake-a | UserPromptSubmit：（空） | Runs '$PM_INTAKE_BIN --query -' with the operator prompt on stdin. The stub | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-intake-a.js:3）。 |
| pm-intake-b | Stop：（空） | A reply needs an intake verdict when this turn (after the last real user entry) | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-intake-b.js:3）。 |
| pm-output-cap | PostToolUse：Bash\|mcp__.* | Opt-in stem: 'pm-output-cap' (hooks/_shared/opt-in.js) + PM gate (hooks/_shared/pm-console.js). | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-output-cap.js:3）。 |
| pm-own-fault-gate | Stop：（空） | function record(env, result, blocked) { | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-own-fault-gate.js:3）。 |
| pm-p0-stop-gate | Stop：（空） | Failure it prevents: the PM seat ends a turn while a P0 task it owns, or that is waiting on the PM, | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-p0-stop-gate.js:4）。 |
| pm-resume-stop | Stop：（空） | Why: the SessionStart hook injects 'fleet pm resume', but a seat can still go on without reading it, or the injection | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-resume-stop.js:3）。 |
| pm-terminal-call-guard | PreToolUse：Bash\|mcp__fleet__task_cancel\|mcp__fleet__task_accept\|mcp__fleet__task_reject；PostToolUse：mcp__fleet__task_accept | (default-on since G6 P1; off with config 'pm_terminal_guard' false or AUTOPILOT_PM_TERMINAL_GUARD=off) | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/pm-terminal-call-guard.js:3）。 |
| post-tool-chain | PreToolUse：.*；PostToolUse：.* | '--parallel <stem>...' (the hooks.json registration, i.e. the formerly parallel set): one process, the hooks run one | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/post-tool-chain.js:3）。 |
| redo-on-reject | Stop：（空） | The gate is the ORIGINAL exact four states, matched without normalization (no-relaxation: | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/redo-on-reject.js:9）。 |
| reload-watch | PostToolUse：.* | Detects mtime changes on plugin/config files and emits a single-line | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/reload-watch.js:3）。 |
| residue-auto-reap | SessionStart：startup\|resume\|clear\|compact | Starts the canonical automatic reaper, 'scripts/repo-residue-sweep.js reap --auto --yes --repo <repo>', DETACHED and | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/residue-auto-reap.js:3）。 |
| rolling-input-record | UserPromptSubmit：（空） | Appends the human's prompt to the seat's rolling file (hooks/lib/rolling-input.js). Prints nothing, logs nothing. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/rolling-input-record.js:4）。 |
| run-approval-gate | PreToolUse：Task\|Agent\|mcp__fleet__dispatch；PostToolUse：Task\|Agent | One confirmation per RUN, then autonomous to the end of it. The owner's ask: | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/run-approval-gate.js:3）。 |
| runs-watch-autostart | SessionStart：startup\|resume\|clear\|compact | Gives a session in an OPTED-IN git repo the live band: write the live pointer and ensure the ONE project | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/runs-watch-autostart.js:3）。 |
| scheduled-wakeup-guard | UserPromptSubmit：（空）；PreToolUse：ScheduleWakeup | A self-scheduled wakeup is delivered as a user turn. It is not a fresh | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/scheduled-wakeup-guard.js:3）。 |
| secret-output-redact | PostToolUse：Bash | PostToolUse Bash: return a response-shaped object; Claude ignores string replacements. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/secret-output-redact.js:3）。 |
| session-handoff | SessionEnd：（空） | Reworked to write machine handoff state only under ~/.autopilot (no repo writes). | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-handoff.js:3）。 |
| session-mode-end | SessionEnd：（空） | 01M7YVR04S7M46JNCTRGR68C47). | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-mode-end.js:3）。 |
| session-mode-refresh | UserPromptSubmit：（空） | 01M7YVR04S7M46JNCTRGR68C47). | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-mode-refresh.js:3）。 |
| session-poll-warn | PreToolUse：CronCreate\|ScheduleWakeup\|Bash | Context lifecycle slice 3: a seat must not keep a long-lived poll or schedule in its own session memory | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-poll-warn.js:3）。 |
| session-start | SessionStart：startup\|resume\|clear\|compact | stdout is added as context for Claude (exit code 0 = context injection). | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-start.js:4）。 |
| session-summary | Stop：（空） | Writes session summary (cwd, git status, recent commits) to | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-summary.js:3）。 |
| session-tasks | PostToolUse：TaskCreate\|TaskUpdate\|TaskList；TaskCreated：（空）；TaskCompleted：（空） | Default-on (mods P1W W1d). Maintains <live>/tasks/<sid>.json, the per-session task list the | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/session-tasks.js:3）。 |
| state-checkpoint | PreCompact：*；PostCompact：* | v2.7.1 was bash + asked Claude to Edit-append context (best-effort, often | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/state-checkpoint.js:3）。 |
| stop-aggregator | Stop：（空） | One registration for every blocking Stop hook. Optional argv: member stems to run instead of all of | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/stop-aggregator.js:4）。 |
| subagent-budget | PreToolUse：Task\|Agent\|mcp__fleet__dispatch；PostToolUse：TaskStop；SubagentStop：（空） | WHY: a game project (2026-10-16/17) ran 104 sonnet subagents in a session with no session-mode level: 8758 turns, | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/subagent-budget.js:3）。 |
| subagent-fleet-task | SessionStart：resume；SessionEnd：（空）；PostToolUse：TaskStop；SubagentStop：（空） | TaskStop / SessionEnd / resume also close the seat subagent registry rows via 'fleet child end' (hooks/lib/child-close.js). | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/subagent-fleet-task.js:4）。 |
| subagent-refill | PreToolUse：Task\|Agent\|mcp__fleet__dispatch；SubagentStart：（空）；SubagentStop：（空） | 01M99DS50K). It is no longer on PostToolUse, UserPromptSubmit or Stop, and it never blocks a Stop. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/subagent-refill.js:4）。 |
| subagent-refill-hint | PreToolUse：Task\|Agent\|mcp__fleet__dispatch；SubagentStart：（空）；SubagentStop：（空） | '{"hooks":{"subagent-refill-hint":true}}' or 'AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT=1'): when enabled, SubagentStop | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/subagent-refill.js:9）。 |
| subagent-self-cap | PostToolUse：.* | WHY: subagent transcripts summed ~606M cache_read tokens in 6 hours across one seat with | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/subagent-self-cap.js:3）。 |
| suggest-compact | PostToolUse：Write\|Edit | Counts Write/Edit tool calls per session; at 50, then every 25, says keep working and to write a handoff file as a backup | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/suggest-compact.js:3）。 |
| task-boundary-clear | PostToolUse：mcp__fleet__task_result；Stop：（空） | Natural breakpoint (context lifecycle slice 3), in two steps so a running piece of work is never cut: | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/task-boundary-clear.js:3）。 |
| test-runner | PostToolUse：Write\|Edit | Finds and runs sibling test files for edited JS/TS code. | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/test-runner.js:3）。 |
| unmerged-ship-advisory | Stop：（空） | Why: a branch with a SHIP-AS-IS review verdict sat unmerged for hours waiting for a batch and nothing noticed. | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/unmerged-ship-advisory.js:3）。 |
| version-drift-check | SessionStart：startup\|resume\|clear\|compact | One-line advisory when your **dev-mode** autopilot clone has fallen behind its | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/version-drift-check.js:3）。 |
| waiting-on-remind | PostToolUse：mcp__fleet__task_progress\|mcp__fleet__task_result | Land-as-you-go check (context lifecycle slice 3): a fleet task entering a waiting state without a typed waiting_on | 預設開 | 改 Rust | 保留功能並降低 Node 執行成本（hooks/waiting-on-remind.js:3）。 |
| work-order-adopt | PostToolUse：Bash\|mcp__fleet__task_progress | Fires on 'mcp__fleet__task_progress' and on 'Bash' commands invoking | opt-in | 改 Rust | 保留功能並降低 Node 執行成本（hooks/work-order-adopt.js:5）。 |

總數：91
