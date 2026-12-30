#!/usr/bin/env node
'use strict';

/**
 * open-decision.js — the "open owner questions" file of a watcher scope (mods P1W W2a-m; contract autopilot.decision/2).
 *
 *   node scripts/open-decision.js open  --category <c> --question <q> [--background <why>] [--waiting-task <id>]... [--option <label>[::<description>]]... | --free-text
 *                                       [--recommendation <label>] [--why <reason>] [--blocks <what stalls>] [--not-authorized <boundary>[:<why the owner must decide>]]
 *                                       [--doa-role <role>] [--doa-tier <tier>] [--target <deploy target>] [--source <who/where>]
 *                                       [--title <short card title, <= 20 characters>] [--kind <decide|go|remind|step|look>] [--premise-source <file>] [--premise-inferred] [--attach <path-or-URL>]...
 *                                       [--operator-step <text>]... [--operator-step-none <reason>] [--not-duplicate-of <id>]... [--not-duplicate-reason <reason>]   (repeatable overrides for a confirmed distinct issue)
 *                                       (repeatable operator steps, or several steps in one value separated by newlines:
 *                                         what the operator must do himself after answering; stored as operator_steps)
 *                                       [--root-run-id <id>] [--cwd <dir>] [--json]     (prints the new id; --json: {ok,id,file,scope_key})
 *   node scripts/open-decision.js open  --category <c> --kind step --question <step text> --executor <address> [--verify <command-or-description>] [--device <what; physical:<x> or 實體<x> = physical non-host thing>] [--cookys-path-tried <26-char id of the failed cookys→sudo attempt>] [--repeat-of <id>] [--background <why>] [--blocks <what stalls>] [--attach <path-or-URL>]... [--source <who/where>]
 *                                       [--root-run-id <id>] [--cwd <dir>] [--json]     (operator action step: no --option or --not-authorized needed)
 *   open --category identity may pass --scope fleet-internal|external --reversible yes|no --signals none|revoke,public,money,own-login,new-login; when all three are present and all-allow-listed (C-442faf8d via PM_CONSTRAINTS_FILE keys allow_scope/allow_reversible/allow_signals) => exit 7, --not-covered-by C-442faf8d:<reason> forces the card
 *   `open` exit codes: 0 = card opened and every --waiting-task hung; 18 = card opened but at least one --waiting-task did not hang (the card id is still printed, --json carries waiting_failed; never re-open, the assignee hangs card:<id> itself); 5 = card opened but no panel can see it (takes precedence over 18). 16 is decision-recall's refusal (no card written), not this one.
 *   node scripts/open-decision.js open ... --category <money|identity|presence|goal|public-release|unbackable-loss|authority>   (REQUIRED on every CLI open: the only seven kinds of question that go to the operator; anything else -> exit 7 with a 拒絕開卡 message, nothing written)
 *   pre-open gate (scripts/lib/card-overreach.js): always on; AUTOPILOT_CARD_PREGATE=off skips it only for an open with none of --tier/--scope/--hangar-path. Omitted --tier defaults to 2; omitted --scope is inferred from --category; omitted --hangar-path stays empty. When those flags are given: tier 0 or 1, fleet-internal+signals=none, fleet-internal+--token existing, or a concrete hangar-path refuses and prints a fleet dispatch line. public-visibility is accepted as public-release. presence only with --kind step and no --execution-item/--option; --kind step may pass --device --location --screen-text --verification. A provided --cookys-path-tried must be a 26-char Crockford id. Precedent (host+asset+action) comes from loadPrecedentCards (fleet decision list --all / show, or OPEN_DECISION_PRECEDENT_JSON, plus AUTOPILOT_GO_LEDGER precedent rows); a hit prints the old answer id unless --not-answered-before. red-line: must cite an anchor in references/red-line-anchors.txt (unreadable file refuses).
 *   node scripts/open-decision.js self-approve --task <id> --rule-ref <ref> --assignee <addr> [--go-ledger <file>] [--daily-summary <file>]   (appends one go-ledger line, clears lane waiting via clearLaneWaiting, one daily-summary line; never opens a card)
 *   node scripts/open-decision.js stats [--since <ISO | Nh|Nd|Nw, default 7d>] [--cwd <dir>] [--json]   (cards opened in the window per category: {schema:"decision-stats/1", since, counts:{money,...,uncategorized}}; patrol's weekly line)
 *   node scripts/open-decision.js open ... --executor <address> [--asker <address>]  (--executor is REQUIRED: who carries out the answer; the PM's own cards name the PM; --asker: who asked)
 *   node scripts/open-decision.js open ... [--due <ISO time | +N(m|h|d|w), e.g. +4h, +1d>] [--kind decide|go|remind]   (dated card / reminder: see "Dated cards" below)
 *   node scripts/open-decision.js open ... --dry-run   (every `open` check and refusal code; writes and sends nothing; `open` only)
 *   node scripts/open-decision.js due-sweep [--cwd <dir>]   (prints `DUE <id> <title>` once per card that became due since the last sweep; exit 0)
 *   node scripts/open-decision.js redeliver [--id <id>] [--cwd <dir>]   (resend the panel answer of every pending_dispatch card the program parked, see "Panel answer delivery")
 *   node scripts/open-decision.js close --id <id> --withdraw <reason> [--by <actor>] [--root-run-id <id>] [--cwd <dir>]   (withdrawn; the card is KEPT, status closed; writes the local record first, then runs `fleet decision claim <id> --withdraw`, see the close --withdraw note below)
 *   node scripts/open-decision.js close --id <id> --panel-done|--panel-dismiss --closed-key <key-or-button>
 *   node scripts/open-decision.js close --id <id> --answer <text> [--executor <address>] [--asker <address>] [--awaiting-operator <step>] [--reask-after <4h|30m|1d>]
 *                                       (with an executor: prints the dispatch JSON and parks the card in pending_dispatch; nothing is sent.
 *                                        any --kind step card, and a card opened with operator_steps, answered with anything but a decline, goes to
 *                                        awaiting_operator_action instead, the same as --awaiting-operator; an explicit --awaiting-operator wins.
 *                                        A step card with neither field uses its question text as awaiting_operator. A decline answer stays open.)
 *   node scripts/open-decision.js close --id <id> --dispatched <task_id>   (pending_dispatch -> closed, once the caller really dispatched; the task is read with `fleet task show`: unreadable, not the full id, or cancelled -> exit 2, card unchanged)
 *   node scripts/open-decision.js close --id <id> --dispatched-msg <message_id>   (pending_dispatch -> closed, closed_via 'fleet_message', when delivered via plain fleet send)
 *   node scripts/open-decision.js close --id <id> --item <answer item id> [--disposition <value>] [--ref <v>] [--evidence <v>]
 *                                       (before any card change, claim, or send: `python3 $PM_DECISION_GATE register --key card:<id>#<item> --disposition <value|execute>`.
 *                                        The external script is the only judge of those values. Unset, missing, timeout, or any exit other than 0 refuses, exit 2, card unchanged.
 *                                        Exit 0 on an already-closed card prints `registered <key>` and stops. Without --item nothing changes.)
 *   node scripts/open-decision.js done  --id <id> [--note <evidence>] [--evidence <path-or-summary>]      (ends awaiting_operator_action; on an open --kind remind card: the reminder is done; with required --note, ends pending_dispatch executed without a dispatch; a --kind step card with stored --verify runs that command before close; a --kind step card without executable --verify requires --evidence; descriptions are stored as verify_text)
 *   node scripts/open-decision.js show  [--root-run-id <id>] [--all] [--json] [--cwd <dir>]    (lists every live card: open questions, awaiting_operator_action, pending_dispatch; --all: closed ones too)
 *   node scripts/open-decision.js show  --id <id> [--json]     (ONE card, closed or not)      list = show without --id
 *   node scripts/open-decision.js backfill --from <file.jsonl> [--apply]   (dry run unless --apply)
 *   node scripts/open-decision.js verify --id <card_id> --answer-id <id> --text-file <file>   (is a relayed owner answer the hub's real one?)
 *
 * One file per scope holds ALL open questions of that scope: <git-common-dir>/autopilot/decisions/<scope_key>.json
 * ({schema, root_run_id, repo_identity, project_key, decisions: [...]}), scope_key = project_key, or project_key--<root>
 * (root through the watcher's safeSegment). Each entry: id, question, background, options [{label, description}] | null,
 * recommendation, why, blocks, not_authorized (why the owner must decide, depth-0 may not), source, opened_at, opened_by_session (+ origin, set only by hooks/ask-decision.js),
 * optional operator_steps (string[], what the operator must do after answering), operator_step_none (reason no steps are needed), not_duplicate_of (string[], explicitly overridden duplicate ids),
 * and not_duplicate_reason (the operator's reason for treating those cards as distinct).
 * `open` appends one entry and never overwrites another. `close --id` KEEPS the entry (BL cardtrail): status 'closed', closed_at (ISO UTC), answer
 * (the answer text, null for a withdrawal); idempotent. The file is never removed. "The entry is in the file" does NOT mean "the card is open":
 * every reader asks the status (src/status/scope-key.js cardState; readFile() returns open questions only, { live: true } adds awaiting_operator_action and pending_dispatch, { all: true } also closed). The watcher reads the file into the job page / live pane (src/status/decision-input.js).
 * `show` and `close --id` cover EVERY scope file of the project (unbound + each root), since a session's root can change mid-way; `open` writes only the current scope.
 * Scope root: --root-run-id > $AUTOPILOT_ROOT_RUN_ID > this session's marker root > unbound.
 * Marker repo wins over the process cwd: `open` with no `--cwd`, when a live session marker names a different git repo than the
 * process cwd (repo_identity comparison; a linked worktree of the same repo is the same repo), writes the card into the marker's
 * repo_root, not the cwd repo, and prints `card routed to marker repo X（cwd 是 Y）` on stderr. A marker that names a repo but has
 * no absolute repo_root refuses (exit 17, nothing written). An explicit `--cwd` is the caller's choice and is never rewritten.
 * A dead marker (expired, no live turn file) is not this session and routes nothing. `close` / `done` / `show` / `list` / `redeliver`
 * with no `--cwd` look in the marker repo first and then in the cwd repo (cards already stranded there). `redeliver` and
 * `redeliver --classify` read both repos together and keep one `pickCards` winner per id.
 *
 * --not-authorized is optional; when given it is the mechanism behind the "inside the DOA, decide yourself" rule. <boundary> is one of
 * read_only | reversible | external | irreversible (the action classes of scripts/resolve-doa.sh) or goal-change | scope-expansion |
 * resources-2x | red-line (the Board-approval rows of skills/ceo-agent/SKILL.md); text after the first ':' is the free-text reason.
 * In an orchestrator session (marker level l3-l6 = autonomous, involvement just-results) a class boundary is accepted only when
 * resolve-doa (--doa-role, default manager; --doa-tier, default sonnet) says that class is `escalate`; a boundary the DOA lets
 * the session do alone (autonomous / logged) is refused: exit 3, decide it yourself. Plain sessions only need a known boundary.
 * If resolve-doa cannot be run, the DOA-independent boundaries (irreversible + the Board rows, `escalate` in every preset) are
 * still accepted with a stderr warning, and the other classes are refused (a gate that cannot verify must not wave them through).
 * --kind <decide|go|remind|step|look> (optional): the card's kind, stored as `kind` on the entry (`decide|go` = decision cards with options/reply under 要你決定;
 * `step` = an operator step under 要你做或看, no options or --not-authorized needed, --executor REQUIRED, --question is the step text, --attach allowed;
 * open without --verify (or --verification) prints a stderr reminder that done will require --evidence (the card still opens, exit code unchanged);
 * `look` = a persistent 給你看 viewer item under 要你做或看, optional --look-target JSON). Absent = unspecified; entries without it read as before.
 * Any other value -> exit 7, nothing is written.
 * --attach <path-or-URL> (repeatable on `open`): stored on the entry in array `attachments`; rendered on the decision pane as a clickable file or Link.
 * Decision recall (Fleet-Task 01M8Q2XXP4P106403D9QWCFW8X): before writing, open compares the question to already-answered cards / the PM ledger / hippo records
 * (scripts/lib/decision-recall.js); a similar answered question -> exit 16, stderr lists card id, answer_id and the answer. `--not-answered-before "<why different>"`
 * (open only) lets it through and appends `not-answered-before: <why>` to the card background. Off: AUTOPILOT_DECISION_RECALL=off. Fail-open on any source error.
 *
 * Dated cards (PM 01M78866 item c). Stored fields: `due_at` (ISO UTC; set by `open --due`, absent = no date) and `kind` ('remind' for a reminder;
 * absent = 'decision'). --due takes an ISO date/time (no offset = local time) or +N followed by m|h|d|w (from now); anything else -> exit 2, nothing written.
 * A card whose due_at is still in the future is "not yet due": `show` lists it LAST, marks it "due <local time>" and leaves it out of the pending count
 * (it is counted on its own line, `not yet due: N`); once due_at has passed it is listed FIRST, marked "due now", and counted. The one judgement is
 * src/status/scope-key.js dueState(card, now) -> 'none' | 'not_due' | 'due' (decision-input.js and the pane use the same function).
 * --kind remind: a reminder, not a question. It takes no --option and no --free-text (either -> exit 2) and is answered with `done --id <id>`
 * (closed, answer "done"). --executor is still required, like every card; --not-authorized is optional.
 * due-sweep: reads every scope file of the project, and for each live card that is due and has not fired for its current due_at, prints ONE line
 * `DUE <id> <title>` (title = the card title, see cardTitle in src/status/decision-input.js) and records it in
 * <decisions dir>/<project_key>.due-sweep.state (schema autopilot.due-sweep/1, { fired: { <id>: <due_at> } }; under a lock), so each card fires once
 * per due_at (a re-dated card fires again; closed cards are pruned). Nothing due -> no output, nothing written. The runs watcher calls the same
 * dueSweep() on every tick (src/status/runs-watch.js) and writes the lines to its log; whichever sweeps first fires the card. No daemon, no timer.
 * close [--option <label> [--free-text <note>] | --free-text <text>] (F4 claim-before-act): when the owner's answer is given, close first runs `fleet decision claim` for
 * the card (scripts/lib/fleet-decision.js). Already answered on the console (claim exit 3) -> the printed console answer is what to act on, and the
 * card is closed; courier unreachable (exit 9) -> retried a bounded number of times, then exit 8 and the card stays open. A host with no fleet
 * binary, or one without `fleet decision`, closes as before. Without --option/--free-text close is a plain ledger close (a withdrawal, not an answer).
 * close --withdraw <reason> writes the local withdrawal first (open and awaiting_operator_action cards alike), then runs `fleet decision claim <id> --withdraw`
 * (bounded retry on exit 9, scripts/lib/fleet-decision.js): exit 0 -> 0; exit 10 (already closed on the hub) counts as success -> 0; exit 13 (hub not received
 * / refused) -> 13, the local record stays withdrawn; exit 9 after retries -> 9; exit 3 (operator already answered) prints the console answer, the local
 * withdrawal is reverted to its original state and 3 is returned (the answer wins over the withdrawal); exit 4 (no such card on the hub) -> 0 with a note;
 * any other error, and a fleet too old for --withdraw (exit 2), prints that the hub card may still be open -> 1; no fleet -> local only, 0; a probe
 * failure -> 1. Every non-zero exit says the local card is withdrawn but the hub has not confirmed, with the same close command to re-run. Re-running
 * --withdraw on a card already closed_via 'withdrawn' re-sends the hub call and returns the same codes, without touching the stored closed_at, reason or
 * withdrawer; a card closed another way still just says not open.
 * --target <name> (optional): the deploy target the question is about. It is judged by `resolve-doa.sh --target` BEFORE any boundary
 * check, in every session mode and for every boundary: production_denied (exit 10) refuses the card, and so does target_unlisted /
 * a failing resolver (fail closed) -> exit 6, nothing is written. A production target is refused, never escalated to the owner.
 * Without --target nothing changes. The caller reports --target itself; a wrong label is an accepted residual risk (see resolve-doa.sh).
 * --option may repeat; at least two are REQUIRED (none or one -> exit 2); a question the owner answers in typed text passes --free-text instead (options null; --free-text with --option -> exit 2).
 * CLI `open` of a decide card (kind absent or `decide`; `go`, `remind`, `step` and `look` are exempt) also requires: --question has exactly one `？` or `?`; --title, when given, is itself a question (contains `？` or `?`, or ends with `嗎`) and still within TITLE_MAX; --recommendation is present, does not end with `？` or `?`, and starts with one --option label (a --free-text card only checks that a recommendation, if given, does not end with `？` or `?`).
 * --premise-source <file> and --premise-inferred are open-only. If that file contains `inferred` or `推算` (case-insensitive), or --premise-inferred is set, --question or --background must also contain `推算` or `inferred`. Library openDecision() does not apply these rules.
 * Other fields are optional text for the owner; an empty value is stored as null. Writes take a project-level open lock plus a scope lock and rename atomically;
 * the live-card duplicate check and append share the project lock across every root scope.
 * Card trail (BL cardtrail). Stored fields a reader (patrol, the panel) may rely on: status ('open' | 'awaiting_operator_action' | 'pending_dispatch' | 'verifying' | 'closed';
 * absent = open), answer (the answer text), closed_at (ISO UTC, set when status becomes closed), answered_at (set on awaiting_operator_action),
 * withdrawn_by (the seat address, namespace/courier/member, that withdrew the card; falls back to the actor when the session has no seat
 * address) and withdrawn_actor (the --by / conversation actor, kept only when withdrawn_by came from the seat address), withdraw_reason and
 * withdrawn_answer (the answer an awaiting card held when it was withdrawn)
 * pending_dispatch_at (ISO UTC, set when status becomes pending_dispatch: patrol's "answered but not dispatched for 30 minutes" reads status + this),
 * dispatched_task_id (set by close --dispatched), dispatched_msg_id (set by close --dispatched-msg), closed_via ('fleet_message' when `close --dispatched-msg` closes it; 'done_without_dispatch' when `done --note` closes a pending_dispatch card),
 * done_note (trimmed `--note` text recorded by `done`), executor and asker (fleet addresses, set at `open --executor/--asker` or at close),
 * awaiting_operator (the step the operator must do; on display of an awaiting_operator_action card without it, its question text is shown instead), backfilled (true on a record made by backfill), operator_steps (string[], optional, set by `open --operator-step`),
 * last_answer + reask_at (optional; a decline answer stays status open, last_answer is that text, reask_at is when to ask again),
 * kind (decide | go | remind | step | look; absent = decision),
 * due_at (ISO UTC; absent = no date; see "Dated cards"),
 * category (money | identity | presence | goal | public-release | unbackable-loss | authority; set by the CLI `open --category`, required there; absent on older and hook-opened cards, which `stats` counts as uncategorized). Field list: this comment and
 * references/review-page.md (decisions); schemas/decision.schema.json validates them.
 * No new status value: operator_steps, last_answer and reask_at are optional. Readers (src/status/scope-key.js cardState) ignore them.
 * Panel answer delivery (PM 01M6ZXJYTQ, 2026-11-09; overrides the earlier PM ruling 01M6RV0Y02 "open-decision never sends"): when the hook verifies an operator answer
 * from the live panel and the card has an executor, PROGRAM code (hooks/advisory-relay.js -> deliverAnswer here, no model) parks the card in pending_dispatch with the
 * answer (answer_id, answer_option, answer_free_text, answer_digest), then runs the shell `fleet send <executor> <text>`, which inside a session signs as THAT session (never
 * `fleet dispatch`, which signs as fleet-cli; FLEET_AS_CLI and FLEET_FYI are stripped). Success: status closed + dispatched_message_id + dispatched_via "send"; one receipt line.
 * Failure (non-zero exit, output that is not {"ok":true,"message_id":...}): the card stays pending_dispatch with dispatch_error + dispatch_attempts, never closed.
 * The card keeps every verified answer in `answers` (append-only, each with sent_message_id/sent_at); one message per answer, oldest unsent first, the card closes after the last
 * (or, when it is --kind step or has operator_steps and the answer is not a decline, lands on awaiting_operator_action instead of closed; a decline stays open with reask_at and is not sent).
 * A replayed answer_id changes nothing. `redeliver` retries those cards with the same function. An answer with a sent_message_id is never sent again. `close --answer` below is the older, caller-dispatches path.
 * close --answer <text> [--executor A] [--asker B] (PM ruling 01M6RV0Y02, overridden for panel answers by PM 01M6ZXJYTQ (2026-11-09): this `close --answer` path sends no dispatch and no fyi; the one thing it sends is the card notice below): records the answer verbatim and
 * prints ONE JSON on stdout: { ok, id, status, answer, pending_dispatch_at, dispatch: { to, task }, fyi: { to, text } | null, then }. The CALLER dispatches
 * `dispatch.task` to `dispatch.to` (and sends `fyi.text` to `fyi.to`) with its own fleet tools, then runs `close --id <id> --dispatched <task_id>`
 * (or `close --id <id> --dispatched-msg <message_id>` when delivered via a plain fleet message, or `done --id <id> --note <evidence>` if the work was executed directly without a dispatch).
 * Until then the card is pending_dispatch (not a question, not closed). --executor falls back to the one stored at open; none anywhere -> the card
 * closes directly, stdout warns "沒有 executor，不會派工", no JSON. --answer is a relay of an answer given elsewhere: it does NOT claim on the
 * fleet courier (use `verify` to prove a relayed answer first).
 * close --id <id> --dispatched <task_id> | --dispatched-msg <message_id>: only a pending_dispatch card; it becomes closed with closed_at and dispatched_task_id (or dispatched_msg_id + closed_via 'fleet_message'). Any other state -> exit 2 with the reason.
 * Plain `close` (and `done` without `--note`) on a pending_dispatch card is refused (exit 2) with one reason line naming `--dispatched <task_id>`, `--dispatched-msg <message_id>`, and `done --id <id> --note <evidence>`.
 * done --id <id> [--note <evidence>]: ends awaiting_operator_action (`--note` optional; if given, trimmed and stored as `done_note`), or ends a
 * pending_dispatch card whose work was carried out without a dispatch (`--note` REQUIRED and non-empty, else exit 2; sets status closed, closed_at,
 * closed_via 'done_without_dispatch', done_note). Refuses an open decide/go card (exit 2). A --kind step card: `done` is accepted while open, awaiting_operator_action or pending_dispatch (pending still requires --note); a card already verifying refuses a concurrent done.
 * A non-executable --verify is stored as verify_text; done requires --evidence. Withdrawal also ends awaiting_operator_action without running verify and preserves its answer as withdrawn_answer.
 * If the card stored `verify` (`open --kind step --verify <command>`), status first becomes verifying, the command runs in its own process group (timeout 120s, then the group is killed), and evidence records rc, the last 20 stdout/stderr lines, and time; rc=0 closes the card; rc!=0 returns awaiting_operator_action with verify_failed and verify_rc. A step card with no verify requires `--evidence <path or command output summary>` (new log, rc, service state) in every eligible state, or done is refused. Stored `awaiting_operator` text from `close --answer --awaiting-operator` is the requested action, not completion evidence.
 * --awaiting-operator <step> (the CALLER decides, nothing is guessed): the answer is recorded but the card goes to awaiting_operator_action instead of
 * closed (with an executor the same dispatch JSON is printed, its task saying the operator still has a step); the panel shows it differently from a
 * question; `close` on such a card is refused (exit 2); `done --id <id> [--note <evidence>]` ends it. The same transition happens with no flag when the card has
 * operator_steps or is --kind step and the answer is not a decline: awaiting_operator becomes those steps joined by newlines, or for a step
 * card with neither field its question text. An explicit --awaiting-operator replaces that text. A decline (DECLINE_ANSWERS: 現在不方便, 晚點, 稍後, 今天不行, not now, later) does not close and does not await: status stays
 * open, last_answer is the text, reask_at defaults to now + 4h (`close --reask-after <4h|30m|1d>` overrides). `show` prints reask_at, and a card
 * whose reask_at is already past is listed first with the marker "re-ask due".
 * `open --not-authorized` whose boundary id (the token before the first `:`, lowercased, same parse as checkNotAuthorized) is credential, presence
 * or external, and that was given no --operator-step, prints one stderr warning suggesting --operator-step. It does not refuse. Only `external` is
 * a boundary `open` accepts today; credential and presence still fail the known-boundary check (exit 2) and the warning is printed as well.
 * backfill --from <file.jsonl>: lines {id, question, answer, closed_at, [opened_at], [executor], [asker], [status], [awaiting_operator]} become records (backfilled: true);
 * status is closed (default when absent) or awaiting_operator_action (kept with its executor; closed_at is then the time it was answered), nothing else;
 * a card already in the store is skipped; a bad line (including a bad status) refuses the whole run (exit 2). Dry run by default; --apply writes.
 * Card notices (fleetcards phase 1, PM ruling 01M6W4RNP6): `open` and `close` (the paths that leave the open state) send ONE fleet message
 * `AUTOPILOT-CARD/1 {json}` to the program PM (AUTOPILOT_CARD_NOTIFY_TO, no default: unset sends nothing) through the shell `fleet send`, which inside a
 * Claude session signs as that session. Best effort: no fleet, no courier or a refused send is silent and changes no exit code. AUTOPILOT_CARD_NOTIFY=off stops it.
 * Node built-ins only. This script writes nothing outside the decisions directory.
 * The library functions openDecision / closeDecisionById are also called by hooks/ask-decision.js (depth-0 AskUserQuestion
 * adds an entry with `origin: "ask_user_question"`; mods P1W HOOKQ).
 * Role gate: a team session that is not PM (lane or lead) does not open an owner card. The CLI and openDecision both
 * refuse before any write (exit 4, message names scripts/request-decision.js). --not-authorized irreversible, and the
 * bare alias --irreversible, are the one boundary that still opens; the CLI then tells the lane on stderr to send that
 * card id to the PM. Both flags may be given; one field is stored.
 * --from-request <r-id> stores from_request on the entry.
 *
 * `open` also ensures a watcher publishes the card (src/status/card-visibility.js: the autostart hook's start path, plus the plain session marker).
 * verify: the hub compares, this host never sees the stored hash. It probes the fleet CLI, then calls lib/fleet-decision.js verify() (local call first,
 * on hub exit 7 a second call with the sha256 of the received text, CRLF->LF, trailing newlines stripped). Pass = exit 0, prints the line 內容核實 (console answer: the text was compared) or 答覆核實 (via=local: only the answer id was proven, the text was NOT compared) plus the
 * hub's STORED answer as JSON: act on that, never on the relayed text. Needs no git repo. Never exits 0 on anything else (fail closed).
 * Verify exits: 9 no fleet binary or no `fleet decision` | 10 hub unreachable | 11 other error / probe failed | 12 unverified (card, answer id or content does not match; the hub does not say which) |
 *       13 verified but the stored answer carries no content (via=local off the owner host): only the answer id is proven.
 * Exit: 0 ok (show: at least one live card) | 1 show: none live (show --id: no such card) | 2 usage / close or --dispatched refused (card not in the needed state) / not a git repo / missing or unknown --not-authorized | 3 open refused: the boundary is inside this session's DOA (or unverifiable) | 4 write failure, or a non-PM team session refused by the role gate (nothing written) |
 *       8 close refused: the card's answer could not be claimed on the fleet courier (unreachable after bounded retries, or an unusable reply); the card stays OPEN |
 *       14 open refused: obvious duplicate live card (nothing written; --not-duplicate-of plus --not-duplicate-reason can document a distinct issue) |
 *       15 open refused: answered card (closed/pending_dispatch/awaiting_operator_action) with matching fingerprint already exists (nothing written; --supersede <id> --supersede-reason <reason> can override) |
 *       7 open refused: --kind is not decide|go|remind|step|look, or --category is missing / not one of the seven, or category=identity lacks / fully matches the allow-list of --scope --reversible --signals (nothing is written) |
 *       6 open refused: --target is a production target, unlisted, or could not be judged (refuse, never escalate; nothing is written) |
 *       5 open: the card IS written and its id printed, but no live panel will show it (isolated env, no flock, unusable live dir, a watcher without --render); stderr names the reason and what to do.
 *       19 a card file is damaged (src/status/scope-key.js scanScopeFile: unparseable, non-object, decisions not an array, or unreadable; an empty file is no card, not damaged) — the read commands still list every good card and name each damaged file on stderr; `show`/`list`/`dismissed`/`stats` return 19 whenever any damaged file was scanned, `show --json` with only damaged files prints {decisions: [], damaged} and 19, `show --id`/`close`/`done`/`redeliver` return 19 only when the target card was not found and a damaged file exists (nothing is written); `open`/`backfill` instead rename a damaged target file to <name>.damaged-<UTC> inside the write lock and proceed.
 *       Library callers (openDecision) are unaffected: only the CLI `open` ensures and reports. AUTOPILOT_RUNS_WATCH_AUTOSTART=0 skips the ensure (the hook's own switch).
 */

const crypto = require('crypto');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scopeFromCwd } = require('../src/status/project-key');
const { scopeKeyOf, commonDirOf, listScopeFiles, scanScopeFile, cardState, pickCards, isOpenEntry, isClosedEntry, isAwaitingEntry, isPendingDispatchEntry, isVerifyingEntry, dueState, dueRank } = require('../src/status/scope-key');
const { withWriteLock } = require('./lib/jsonl-store');
const { checkOperatorSteps } = require('./lib/operator-step-check');
const { showTask } = require('./lib/pm-readback');
const OPERATOR_STEP_HINT = 'open-decision: 缺少 --operator-step：請說明位置（網址/IP/主機:port/檔案路徑）、動作（指令或點哪裡）、驗證（做完如何確認）。例如：--operator-step \'打開 https://<private-ip>/ 執行 `設定密碼` 並確認結果\'；若無須操作可用 --operator-step-none "理由"。';

const SCHEMA = 'autopilot.decision/2';
const SAFE_ROOT = /^[A-Za-z0-9._-]+$/;
const SAFE_ID = /^[A-Za-z0-9._-]+$/;

// Decline answers keep the card open. One list. Match is trim + case-fold, the whole text, not a substring.
const DECLINE_ANSWERS = Object.freeze(['現在不方便', '晚點', '稍後', '今天不行', 'not now', 'later']);
const REASK_DEFAULT_MS = 4 * 60 * 60 * 1000;
// Boundary ids (token before the first ':', lowercased, the same parse as checkNotAuthorized) that usually leave the operator a step.
// `external` is the one DOA_CLASSES accepts. `credential` and `presence` are named the same way; they are not added to the accepted list.
const OPERATOR_STEP_HINT_IDS = new Set(['credential', 'presence', 'external']);
function isDeclineAnswer(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim().toLowerCase();
  return t !== '' && DECLINE_ANSWERS.some((d) => d.toLowerCase() === t);
}
function parseReaskAfter(raw) {
  if (raw === undefined) return { ms: REASK_DEFAULT_MS };
  const m = /^(\d+)(m|h|d)$/.exec(String(raw).trim());
  if (!m) return { error: '--reask-after needs a duration like 4h, 30m or 1d' };
  const n = Number(m[1]);
  const unit = m[2] === 'm' ? 60000 : m[2] === 'h' ? 3600000 : 86400000;
  return { ms: n * unit };
}
function reaskAt(ms, nowMs = Date.now()) {
  return new Date(nowMs + ms).toISOString();
}
function reaskDue(e, nowMs = Date.now()) {
  if (!e || typeof e !== 'object' || !isOpenEntry(e)) return false;
  const t = Date.parse(e.reask_at);
  return Number.isFinite(t) && t <= nowMs;
}
function joinedOperatorSteps(entry) {
  if (!entry || !Array.isArray(entry.operator_steps)) return null;
  const steps = entry.operator_steps.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  return steps.length ? steps.join('\n') : null;
}
// Explicit --awaiting-operator wins. A blank explicit counts as not given, so a --kind step card
// still falls through to the steps stored at open, then its question. Otherwise the steps stored
// at open. A --kind step card always waits for the operator's machine evidence after a non-decline
// answer: with neither field, its question is the step. null = do not auto-await.
function awaitingTextFor(entry, explicit) {
  if (explicit !== undefined && explicit !== null) {
    const t = String(explicit).trim();
    if (t) return t;
  }
  const steps = joinedOperatorSteps(entry);
  if (steps) return steps;
  if (entry && entry.kind === 'step') {
    const question = typeof entry.question === 'string' ? entry.question.trim() : '';
    if (question) return question;
  }
  return null;
}
function notAuthorizedBoundaryId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  const at = value.indexOf(':');
  return (at < 0 ? value : value.slice(0, at)).trim().toLowerCase();
}

function usage(message, out = process.stderr) {
  if (message) out.write(`open-decision: ${message}\n`);
  out.write('usage: open-decision.js open --category <money|identity|presence|goal|public-release|unbackable-loss|authority> --question <q> [--background <why>] [--waiting-task <id>]... [--option <label>[::<description>]]... | --free-text [--recommendation <label>] [--why <reason>] [--blocks <what stalls>] [--not-authorized <boundary>[:<why the owner must decide>]] [--irreversible] [--from-request <r-id>] [--doa-role <role>] [--doa-tier <tier>] [--target <deploy target>] [--source <who/where>] [--kind <decide|go|remind|step|look>] [--due <ISO time | +N(m|h|d|w)>] [--not-answered-before <why this differs from an answered question>] [--premise-source <file>] [--premise-inferred] [--attach <path-or-URL>]... [--dry-run] [--root-run-id <id>]\n'
    + '       --category values: money（錢） identity（身分：操作員本人的登入、憑證、金鑰、scope） presence（到場） goal（改目標） public-release（對外） unbackable-loss（無備份的損失） authority（改授權）\n'
    + '       決定卡（沒有 --kind，或 --kind decide；go/remind/step/look 不在此限）：--question 恰好一個問號（？或?）；--title 若有給，本身要是問題（含？或?，或以嗎結尾，仍 <= 20）；--recommendation 必填、以某個 --option 標籤開頭、不可以？或?結尾（--free-text 只在有建議時拒絕問號結尾）。--premise-source <檔> 的內容若含 inferred 或推算（不分大小寫），或帶了 --premise-inferred，則 --question 或 --background 也必須含推算或 inferred。這兩支旗標只用於 open。\n'
    + '       open-decision.js open --category <c> --kind step --question <step text> --executor <address> [--verify <command>] [--repeat-of <id>] [--background <why>] [--blocks <what stalls>] [--attach <path-or-URL>]... [--source <who/where>] [--root-run-id <id>]\n'
    + '       open-decision.js stats [--since <ISO|7d>] [--json]\n       open-decision.js close --id <id> [--root-run-id <id>]\n       open-decision.js close --id <id> --withdraw <reason> [--by <actor>]   (local withdrawal first, then `fleet decision claim <id> --withdraw`; hub exit 13 -> 13, 9 -> 9, 3 prints the console answer and reverts the local withdrawal, 0/10/4 -> 0, old fleet or other errors -> 1, no fleet -> local only 0, probe failure -> 1; non-zero exits say 本機已撤回，中樞未確認 with the same command to re-run)\n       open-decision.js close --id <id> --answer <text> [--executor <address>] [--asker <address>] [--awaiting-operator <step>] [--reask-after <4h|30m|1d>]\n       open-decision.js close --id <id> --dispatched <task_id>\n       open-decision.js close --id <id> --dispatched-msg <message_id>\n       open-decision.js close --id <id> --item <answer item id> [--disposition <value>] [--ref <v>] [--evidence <v>]   (close only; --disposition/--ref/--evidence need --item; registers card:<id>#<item> with $PM_DECISION_GATE before any card change, default disposition execute)\n       open-decision.js done --id <id> [--note <evidence>] [--evidence <path-or-summary>]\n       open-decision.js verify --id <card_id> --answer-id <id> --text-file <file>\n       open-decision.js show [--root-run-id <id>] [--all] [--json]\n       open-decision.js show --id <id> [--json]\n       open-decision.js list [--all] [--json]\n       open-decision.js backfill --from <file.jsonl> [--apply]\n       open-decision.js due-sweep\n       open-decision.js redeliver --classify [--cwd <dir>]   (read-only: count the pending_dispatch cards by failure kind, 環境類 / 對方拒收類; sends nothing)\n       (decision open REQUIRES --executor <address>; it also takes --asker <address> --title <short title, <= 20 characters> --due <ISO time | +N(m|h|d|w)>; a remind card takes no --option/--free-text; --operator-step <text>, repeatable or newline-separated; --kind step accepts --verify <command-or-description>: executable commands run on done; descriptions require --evidence; close --withdraw also ends awaiting_operator_action)\n');
  return 2;
}

function parse(argv) {
  const out = { _: [], option: [], 'waiting-task': [] };
  const valued = new Set(['question', 'background', 'option', 'waiting-task', 'recommendation', 'why', 'blocks', 'not-authorized', 'doa-role', 'doa-tier', 'source', 'id', 'root-run-id', 'cwd', 'answer-id', 'text-file']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const name = a.slice(2);
    if (valued.has(name)) {
      if (i + 1 >= argv.length) return { error: `--${name} needs a value` };
      const v = argv[i + 1]; i += 1;
      if (name === 'option' || name === 'waiting-task') out[name].push(v); else out[name] = v;
    } else if (name === 'json' || name === 'free-text' || name === 'classify') out[name] = true;
    else return { error: `unknown argument: ${a}` };
  }
  return out;
}

function sessionRoot() {
  const raw = process.env.AUTOPILOT_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || process.env.CODEX_THREAD_ID;
  if (!raw) return { root: null, session: null, why: 'no session id in the environment', marker: null };
  const session = String(raw).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  // One shared judgement (session-mode.js readSessionRoot): an expired marker whose session is still alive keeps its root.
  try {
    const r = require('./session-mode.js').readSessionRoot(session);
    // Only a live marker names "this session's repo". An expired marker with no turn file is not it.
    const marker = r.live_via && r.marker && typeof r.marker === 'object' ? r.marker : null;
    return { root: r.root, session, marker, why: r.root ? null : (!r.found ? 'no session marker' : (r.expired ? 'session marker expired and no live turn file' : 'marker has no root_run_id')) };
  } catch (_error) {
    return { root: null, session, marker: null, why: 'session marker unreadable' };
  }
}

// The working tree the card file is written under. Used to name the repo in the marker-routing note.
function repoTop(dir) {
  try {
    const r = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch (_error) { /* not a repo: the path itself */ }
  return path.resolve(dir);
}

// null when there is nothing to route (no live marker, same git repo, or the marker names no repo).
// Otherwise { cardRepo, markerRepo, markerRoot }: the two repo paths to print, and the marker's absolute repo_root (null when it has none). Comparison is repo_identity (git-common-dir),
// so a linked worktree of the marker repo is the same repo and does not warn.
function cardRepoMismatch(cardCwd, marker) {
  if (!marker || typeof marker !== 'object') return null;
  const markerRoot = typeof marker.repo_root === 'string' && path.isAbsolute(marker.repo_root) ? marker.repo_root : null;
  let markerIdentity = null;
  if (markerRoot) {
    try { markerIdentity = scopeFromCwd(markerRoot).repo_identity; } catch (_error) { markerIdentity = null; }
  }
  if (!markerIdentity && typeof marker.repo_identity === 'string' && marker.repo_identity) markerIdentity = marker.repo_identity;
  if (!markerIdentity) return null;
  const cardAbs = path.resolve(cardCwd);
  let cardIdentity = null;
  try { cardIdentity = scopeFromCwd(cardAbs).repo_identity; } catch (_error) { cardIdentity = null; }
  if (!cardIdentity || cardIdentity === markerIdentity) return null;
  const markerLabel = markerRoot || (markerIdentity.startsWith('git-common-dir:') ? markerIdentity.slice('git-common-dir:'.length) : markerIdentity);
  return { cardRepo: repoTop(cardAbs), markerRepo: markerLabel, markerRoot };
}

// ---- --not-authorized: the DOA check (BL-0309 item 3) ----
const DOA_CLASSES = ['read_only', 'reversible', 'external', 'irreversible'];
const BOARD_BOUNDARIES = ['goal-change', 'scope-expansion', 'resources-2x', 'red-line'];
const ALWAYS_OWNER = new Set(['irreversible', ...BOARD_BOUNDARIES]); // `escalate` under every preset of scripts/resolve-doa.sh
const RESOLVE_DOA = path.join(__dirname, 'resolve-doa.sh');
const boundaryList = () => [...DOA_CLASSES, ...BOARD_BOUNDARIES].join(' | ');

// The orchestrator marker (level l3-l6) is the repo's definition of an autonomous session (involvement preset just-results).
// No argument: the env-keyed session (what a CLI shell carries). A library caller that knows the caller's session
// (the hooks get it in their payload) passes it, as session-mode.js readSessionRecord documents.
function isAutonomous(session) {
  try { return require('./session-mode.js').isAutonomousSession(session); } catch (_error) { return false; }
}

// -> { actions } | { failure } ; never throws. The caller's cwd carries the project doa-config override ($PWD).
function runResolveDoa(cwd, role, tier) {
  try {
    const r = spawnSync('bash', [RESOLVE_DOA, '--role', role, '--tier', tier], { cwd, encoding: 'utf8', timeout: 10000 });
    if (r.error) return { failure: r.error.message };
    if (r.status !== 0) return { failure: `exit ${r.status}: ${String(r.stderr || '').trim().split('\n')[0] || 'no output'}` };
    const j = JSON.parse(r.stdout);
    if (!j || typeof j.actions !== 'object') return { failure: 'no actions in the output' };
    return { actions: j.actions, preset: j.preset, source: j.source };
  } catch (error) {
    return { failure: error.message };
  }
}

// -> { refused?: string } ; --target is judged by resolve-doa before anything else. Only a clean exit 0 (staging) lets the card on.
function checkTarget(cwd, role, tier, target) {
  try {
    const r = spawnSync('bash', [RESOLVE_DOA, '--role', role, '--tier', tier, '--target', target], { cwd, encoding: 'utf8', timeout: 10000 });
    if (r.error) return { refused: `resolve-doa could not run (${r.error.message}); fail closed` };
    if (r.status === 0) return {};
    if (r.status === 10) return { refused: `production_denied: "${target}" is a production target; agents may not act on it and no card can authorise it (refuse, never escalate)` };
    if (r.status === 11) return { refused: `target_unlisted: "${target}" is not on the production table (or the table is malformed); fail closed` };
    return { refused: `resolve-doa --target failed (exit ${r.status}: ${String(r.stderr || '').trim().split('\n')[0] || 'no output'}); fail closed` };
  } catch (error) {
    return { refused: `resolve-doa --target failed (${error.message}); fail closed` };
  }
}

// -> { code: 0|2|3, message?, warning? }
function checkNotAuthorized(raw, { cwd, role, tier, autonomous }) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  // --not-authorized is optional: question, options, and recommendation are enough for a person to decide.
  if (!value) return { code: 0 };
  const at = value.indexOf(':');
  const id = (at < 0 ? value : value.slice(0, at)).trim().toLowerCase();
  if (!DOA_CLASSES.includes(id) && !BOARD_BOUNDARIES.includes(id)) return { code: 2, message: `--not-authorized "${id}" is not a known boundary; use one of ${boundaryList()}` };
  if (BOARD_BOUNDARIES.includes(id) || !autonomous) return { code: 0 };
  const doa = runResolveDoa(cwd, role, tier);
  if (doa.failure) {
    if (ALWAYS_OWNER.has(id)) return { code: 0, warning: `resolve-doa failed (${doa.failure}); "${id}" is owner-only under every preset, so the card is opened unverified` };
    return { code: 3, message: `resolve-doa failed (${doa.failure}), so "${id}" cannot be checked against the DOA; fix resolve-doa, or use a boundary that is owner-only in every preset (irreversible | ${BOARD_BOUNDARIES.join(' | ')})` };
  }
  const action = doa.actions[id];
  if (action === 'escalate') return { code: 0 };
  return { code: 3, message: `this is inside your DOA, decide it yourself: ${id} is "${action}" for role ${role} / tier ${tier} (preset ${doa.preset}, source ${doa.source}); a card is only for what resolve-doa marks "escalate" or a Board-approval boundary` };
}

const text = (v) => (typeof v === 'string' && v.trim() ? v : null);

// A stored entry that can be shown: an id, a question, a parseable opened_at. Anything else is dropped on read.
function validEntry(e) {
  return e && typeof e === 'object' && typeof e.id === 'string' && e.id && typeof e.question === 'string' && e.question;
}

// The OPEN questions of a scope file ([] = none / unreadable / another schema). An answered card stays in the file as a record: closed, or
// awaiting_operator_action / pending_dispatch (answered, someone still has a step). `{ live: true }` also returns those two, `{ all: true }` every
// card. "In the file" is never "open": ask the state (scope-key.js cardState), not the file.
function readFile(file, { all = false, live = false } = {}) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && v.schema === SCHEMA && Array.isArray(v.decisions) ? v.decisions.filter((e) => validEntry(e) && (all || (live ? !isClosedEntry(e) : isOpenEntry(e)))) : [];
  } catch (_error) {
    return [];
  }
}

function scopeFile(cwd, root) {
  const scope = scopeFromCwd(path.resolve(cwd || process.cwd()));
  const commonDir = commonDirOf(scope.repo_identity);
  if (!scope.project_key || !commonDir) return null;
  const dir = path.join(commonDir, 'autopilot', 'decisions');
  return { scope, dir, key: scopeKeyOf(scope.project_key, root || null), file: path.join(dir, `${scopeKeyOf(scope.project_key, root || null)}.json`) };
}

// ---- damaged card files (exit 19) ----
// One line per damaged file, the CLI layer's only output for damage: scope-key.js scanScopeFile decides damage
// vs "not mine"; these helpers just report it. Callers that write must never lose the original bytes: the write
// paths rename a damaged target file first (preserveDamagedFile), never overwrite it. Output carries the file's
// own name only (path.basename) — never the absolute path: the pane prints it inside a narrow row.
const DAMAGED_EXIT = 19;
const damagedLine = (d) => `open-decision: 卡檔損壞：${path.basename(d.file)} — ${d.error}`;
function reportDamaged(damaged) {
  for (const d of damaged || []) process.stderr.write(`${damagedLine(d)}\n`);
}
// The damaged scope files of this project are collected inline by projectScopes / projectScopeFiles (opts.damaged) and
// the due sweep; there is no standalone collector.
// Compact UTC stamp for the preserved name: YYYYMMDDTHHMMSSZ, plus a per-process suffix when needed.
function damagedStamp(now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}T${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}Z`;
}
// Inside the scope-file write lock: if `file` exists and is damaged, rename it to <name>.damaged-<stamp> in the
// same directory (rename only — never delete, never overwrite an existing preserved file). -> true when a
// damaged file was preserved; throws on a rename failure so the caller refuses instead of overwriting.
function preserveDamagedFile(file, { schema, projectKey, identity }) {
  if (!fs.existsSync(file)) return false;
  const scanned = scanScopeFile(file, { schema, projectKey, identity });
  if (!scanned || !scanned.damaged) return false;
  const base = `${file}.damaged-${damagedStamp()}`;
  let dest = base;
  for (let n = 2; fs.existsSync(dest); n += 1) dest = `${base}-${n}`;
  fs.renameSync(file, dest);
  process.stderr.write(`open-decision: 卡檔損壞，已保留為 ${path.basename(dest)}，再寫入新檔\n`);
  return true;
}

// Every scope file of this project (unbound + each root) with its valid entries: [{ file, entries }]. `show` and `close --id`
// look across all of them, so a card opened before the session's root changed is still seen and closable. `open` writes only sf.file.
// opts.damaged, when supplied, is filled with the damaged scope files encountered (the caller prints / counts them);
// the return shape itself is unchanged.
function projectScopes(sf, opts) {
  const out = [];
  for (const file of listScopeFiles(sf.dir, sf.scope.project_key)) {
    const scanned = scanScopeFile(file, { schema: SCHEMA, projectKey: sf.scope.project_key, identity: sf.scope.repo_identity });
    if (scanned && scanned.damaged) { if (opts && Array.isArray(opts.damaged)) opts.damaged.push(scanned); continue; }
    if (!scanned || !scanned.ok) continue;
    const entries = readFile(file, opts);
    if (entries.length) out.push({ file, entries });
  }
  return out;
}

// Paths of this project's scope files that hold at least one card readFile accepts. `show`, `close --id`, and
// hooks/advisory-relay.js share this walk. `root` does not select the list: every unbound and root file is included.
// opts.damaged, when supplied, is filled with the damaged scope files encountered; the return shape is unchanged.
function projectScopeFiles(cwd, opts) {
  const sf = scopeFile(cwd, null);
  if (!sf) return [];
  return projectScopes(sf, opts).map((s) => s.file);
}

const DUPLICATE_STOPWORDS = new Set(['the', 'a', 'an', 'is', 'are', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'at', '請', '是否', '這個', '那個', '以及', '與', '的', '了', '嗎', '呢', '要', '有', '把']);
const DUPLICATE_JACCARD_THRESHOLD = 0.9;
function duplicateFields(card) {
  return [card && card.question, card && card.title, card && card.blocks].filter((v) => typeof v === 'string').join(' ').toLowerCase();
}
function duplicateTokens(card) {
  const tokens = new Set();
  for (const m of duplicateFields(card).matchAll(/[a-z0-9]+(?:[.-][a-z0-9]+)*|[\u3400-\u9fff]+/g)) {
    const part = m[0];
    if (/^[a-z0-9]/.test(part)) {
      if (!DUPLICATE_STOPWORDS.has(part)) tokens.add(part);
      continue;
    }
    const chars = Array.from(part);
    if (chars.length === 1) tokens.add(chars[0]);
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const bigram = chars[i] + chars[i + 1];
      if (!DUPLICATE_STOPWORDS.has(bigram)) tokens.add(bigram);
    }
  }
  return tokens;
}
function hostTokens(card) {
  return new Set([...duplicateFields(card).matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?=[a-z0-9.-]*[a-z])(?=[a-z0-9.-]*-)[a-z0-9]+(?:[.-][a-z0-9]+)+\b|\b(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z][a-z0-9]{4,}\b/g)].map((m) => m[0]));
}
// Pure comparison. Callers pass live cards so this function can also be unit-tested without storage.
function findDuplicateCards(entries, candidate) {
  if (!candidate || typeof candidate.category !== 'string') return [];
  const ct = duplicateTokens(candidate);
  const ch = hostTokens(candidate);
  const result = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.category !== candidate.category || entry.id === candidate.id || isClosedEntry(entry)) continue;
    const et = duplicateTokens(entry);
    const eh = hostTokens(entry);
    const common = [...ct].filter((t) => et.has(t));
    const union = new Set([...ct, ...et]);
    const jaccard = union.size ? common.length / union.size : 0;
    const sharedHosts = [...ch].filter((h) => eh.has(h));
    const conflictingHosts = ch.size > 0 && eh.size > 0 && sharedHosts.length === 0;
    const sharedKeywords = common.filter((t) => !ch.has(t) && !eh.has(t));
    const sharedAction = sharedKeywords.some((token) => /重開|替換|檢查|更新|韌體|電源|重置|restart|replace|check|update|firmware|power|reset/.test(token));
    const hostMatch = sharedHosts.length > 0 && sharedAction;
    if (!conflictingHosts && (hostMatch || jaccard >= DUPLICATE_JACCARD_THRESHOLD)) {
      result.push({ id: entry.id, title: entry.title || String(entry.question || '').slice(0, 20), score: Number(Math.max(jaccard, hostMatch ? 0.9 : 0).toFixed(3)), reason: hostMatch ? 'shared-host-and-keywords' : 'token-jaccard' });
    }
  }
  return result;
}
const ANSWERED_CARD_STATES = new Set(['closed', 'pending_dispatch', 'awaiting_operator_action']);
function normalizeFingerprintPart(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  return Array.from(cleaned).slice(0, 120).join('');
}
function cardFingerprint(card) {
  if (!card || typeof card !== 'object') return '';
  const topic = (typeof card.question === 'string' && card.question.trim()) ? card.question : card.title;
  return [
    normalizeFingerprintPart(topic),
    normalizeFingerprintPart(card.executor),
    normalizeFingerprintPart(card.category),
  ].join('|');
}
function findAnsweredDuplicate(entries, candidate) {
  const fp = cardFingerprint(candidate);
  if (!fp || fp === '||') return null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || entry.id === candidate.id) continue;
    if (!ANSWERED_CARD_STATES.has(cardState(entry))) continue;
    if (entry.closed_via === 'withdrawn' || entry.closed_via === 'panel_dismiss') continue;
    if (cardFingerprint(entry) === fp) return entry;
  }
  return null;
}
function allProjectCards(cwd) {
  const copies = projectScopeFiles(cwd, { all: true }).flatMap((file) => readFile(file, { all: true }).map((e) => ({ file, e })));
  return pickCards(copies).map((item) => item.e);
}
function liveProjectCards(cwd) {
  return allProjectCards(cwd).filter((entry) => !isClosedEntry(entry));
}
function reportRelatedCards(cwd, closedEntry) {
  for (const match of findDuplicateCards(liveProjectCards(cwd), closedEntry)) {
    process.stderr.write(`同主題還有 ${match.id}（${match.title || '未命名'}），請一併處理\n`);
  }
}

// The card `id` across every scope file: { file, entry } or null, using the same pickCards winner as `show --id`.
// `{ all: true }` finds the winner in any state (show --id, done, close --dispatched*, backfill); `{ live: true }` returns it unless closed; default returns it only when open.
let strayFallbackCwd = null; // set by main(): the process-cwd repo searched after the marker repo (cards stranded there)
let siblingCloseSearch = false; // set by main(): close/done only, and reset on every other call

// Another ledger in the same decisions directory. Counted only when it parses, schema matches, both identity
// fields are strings, and scopeKeyOf(project_key, root) is the file name. A name that disagrees is ignored.
function readSiblingLedger(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!v || typeof v !== 'object' || v.schema !== SCHEMA || !Array.isArray(v.decisions)) return null;
    if (typeof v.project_key !== 'string' || typeof v.repo_identity !== 'string') return null;
    if (scopeKeyOf(v.project_key, v.root_run_id || null) !== path.basename(file, '.json')) return null;
    return v;
  } catch (_error) {
    return null;
  }
}

// Hits for `id` in every other *.json of this decisions dir, merged with ownHits. Live copies under two
// project_keys (own key counts; or one sibling key whose live files do not share a repo_identity) refuse.
function siblingHitsForClose(cwd, id, ownHits) {
  const kept = ownHits || [];
  const sf = scopeFile(cwd, null);
  if (!sf) return kept;
  const own = new Set(listScopeFiles(sf.dir, sf.scope.project_key));
  let names = [];
  try { names = fs.readdirSync(sf.dir); } catch (_error) { return kept; }
  const hits = [];
  for (const n of names.sort()) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(sf.dir, n);
    if (own.has(file)) continue;
    const v = readSiblingLedger(file);
    if (!v) continue;
    for (const e of v.decisions) {
      if (e && e.id === id) hits.push({ file, e, project_key: v.project_key, repo_identity: v.repo_identity });
    }
  }
  const liveByKey = new Map();
  for (const h of hits) {
    if (isClosedEntry(h.e)) continue;
    const key = h.project_key;
    if (!liveByKey.has(key)) liveByKey.set(key, []);
    if (!liveByKey.get(key).includes(h.file)) liveByKey.get(key).push(h.file);
  }
  const ownKey = sf.scope.project_key;
  for (const h of kept) {
    if (isClosedEntry(h.e)) continue;
    if (!liveByKey.has(ownKey)) liveByKey.set(ownKey, []);
    if (!liveByKey.get(ownKey).includes(h.file)) liveByKey.get(ownKey).push(h.file);
  }
  const refuse = (files) => {
    process.stderr.write(`open-decision: ${files.slice().sort().join(' ')} hold live ${id}; nothing written\n`);
    process.exit(2);
  };
  if (liveByKey.size > 1) refuse([...liveByKey.values()].flat());
  if (liveByKey.size === 1) {
    const sibLiveHits = hits.filter((h) => liveByKey.get([...liveByKey.keys()][0]).includes(h.file) && !isClosedEntry(h.e));
    const sibFiles = [];
    for (const h of sibLiveHits) if (!sibFiles.includes(h.file)) sibFiles.push(h.file);
    if (sibFiles.length > 1) {
      const idents = new Set(sibLiveHits.map((h) => h.repo_identity));
      if (idents.size !== 1) refuse(sibFiles);
    }
  }
  const ownLive = liveByKey.has(ownKey);
  const sibLive = [...liveByKey.keys()].some((k) => k !== ownKey);
  if (ownLive || (!sibLive && kept.length)) return kept;
  if (sibLive) return hits.filter((h) => !isClosedEntry(h.e)).map(({ file, e }) => ({ file, e }));
  return hits.map(({ file, e }) => ({ file, e }));
}

function findCard(cwd, id, opts, damaged) {
  const ownIn = (dir) => projectScopeFiles(dir, { all: true, ...(Array.isArray(damaged) ? { damaged } : {}) }).flatMap((file) => readFile(file, { all: true }).filter((e) => e.id === id).map((e) => ({ file, e })));
  // close/done: each directory's search includes its sibling ledgers, so the fallback is decided on the merged result.
  const hitsIn = (dir) => (siblingCloseSearch ? siblingHitsForClose(dir, id, ownIn(dir)) : ownIn(dir));
  let hits = hitsIn(cwd);
  if (!hits.length && strayFallbackCwd) hits = hitsIn(strayFallbackCwd);
  const live = (list) => list.some((h) => !isClosedEntry(h.e));
  if (siblingCloseSearch && strayFallbackCwd && hits.length && !live(hits)) { // only closed copies here: a live card in the fallback wins
    const stray = hitsIn(strayFallbackCwd);
    if (live(stray)) hits = stray;
  }
  const w = pickCards(hits)[0];
  if (!w) return null;
  if (opts && opts.all) return { file: w.file, entry: w.e };
  if (opts && opts.live) return isClosedEntry(w.e) ? null : { file: w.file, entry: w.e };
  return isOpenEntry(w.e) ? { file: w.file, entry: w.e } : null;
}

// Like findCard({ all: true }) (read-only views: show --id).
function findBest(cwd, id, damaged) {
  return findCard(cwd, id, { all: true }, damaged);
}

const repeatBaseQuestion = (question) => String(question || '').trim().replace(/（第\s*\d+\s*次）$/, '').trim();
function taipeiDateTime(value) {
  const ms = Date.parse(value || '');
  if (!Number.isFinite(ms)) return '未知時間';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const get = (name) => parts.find((p) => p.type === name)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}
const withRepeatSuffix = (question, n) => `${repeatBaseQuestion(question)}（第 ${n} 次）`;
function repeatNumber(cwd, entry, seen = new Set()) {
  if (!entry || seen.has(entry.id)) return 1;
  seen.add(entry.id);
  if (Number.isInteger(entry.repeat_n) && entry.repeat_n >= 2) return entry.repeat_n;
  if (typeof entry.repeat_of !== 'string') return 1;
  const prior = findBest(cwd, entry.repeat_of);
  return prior ? repeatNumber(cwd, prior.entry, seen) + 1 : 1;
}
function repeatDetails(cwd, entry) {
  const closedMs = Date.parse(entry.closed_at || '');
  const date = Number.isFinite(closedMs) ? new Date(closedMs) : new Date(0);
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  return { entry, repeat_n: repeatNumber(cwd, entry) + 1, hhmm };
}
function repeatContext(entry, details = null) {
  const d = details || { hhmm: new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(Date.parse(entry.closed_at || ''))) };
  return `上一張 ${entry.id} 在 ${d.hhmm} 台北時間 被關掉（closed_via ${entry.closed_via || '未記錄'}），沒有完成的紀錄。`;
}
function findRecentRepeat(cwd, question, executor, nowMs) {
  if (typeof executor !== 'string' || !executor) return null;
  const wanted = repeatBaseQuestion(question);
  const cutoff = nowMs - 14 * 24 * 60 * 60 * 1000;
  return projectScopeFiles(cwd, { all: true }).flatMap((file) => readFile(file, { all: true }))
    .filter((e) => isClosedEntry(e) && (e.answer === null || e.answer === undefined)
      && e.executor === executor && repeatBaseQuestion(e.question) === wanted && Number.isFinite(Date.parse(e.closed_at || ''))
      && Date.parse(e.closed_at) >= cutoff && Date.parse(e.closed_at) <= nowMs)
    .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at))[0] || null;
}

// After closing the winning record in `winnerFile`, close any stale non-closed copies of `id` in other scope files
// with the same closing fields (`closed_at`, `closed_via`, etc.) so per-file readers and `show --all` never disagree.
function closeStaleCopies(cwd, id, winnerFile, patch) {
  const closedPatch = { ...patch, status: 'closed', reask_at: undefined };
  const files = new Set(projectScopeFiles(cwd, { live: true }));
  if (siblingCloseSearch) {
    const winner = readSiblingLedger(winnerFile);
    const sf = scopeFile(cwd, null);
    if (winner && sf) {
      let names = [];
      try { names = fs.readdirSync(sf.dir); } catch (_error) { names = []; }
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        const file = path.join(sf.dir, n);
        const v = readSiblingLedger(file);
        if (v && v.project_key === winner.project_key) files.add(file);
      }
    }
  }
  for (const file of files) {
    if (file === winnerFile) continue;
    const r = patchDecision(file, id, closedPatch, { any: true, isOurs: (e) => !isClosedEntry(e) });
    if (r.status === 'error') return r;
  }
  return { status: 'ok' };
}

// Cards this session opened that sit in the UNBOUND scope file (no root in the file): [{ id, file }]. The owner-question-guard
// uses it to tell a session that has a root that its card landed where a root-scoped panel will not list it. Never throws.
function unboundCardsOf(cwd, session) {
  try {
    const out = [];
    for (const file of projectScopeFiles(cwd)) {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (v && v.root_run_id) continue;
      for (const e of readFile(file)) if (e.opened_by_session === session) out.push({ id: e.id, file });
    }
    return out;
  } catch (_error) {
    return [];
  }
}

function writeEntries(sf, root, entries) {
  if (entries.length === 0) { fs.unlinkSync(sf.file); return; }
  const body = { schema: SCHEMA, root_run_id: root || null, repo_identity: sf.scope.repo_identity, project_key: sf.scope.project_key, decisions: entries };
  const tmp = `${sf.file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, sf.file);
}

function mirrorFailed(kind, branch, repo, error) {
  const detail = String(error && error.message || error).replace(/[\r\n]+/g, ' ');
  const line = `open-decision: decision store mirror failed (${kind}, ${branch}, repo=${repo}): ${detail}; card remains authoritative`;
  process.stderr.write(`${line}\n`);
  try {
    const dir = path.join(require('./lib/state-dir').stateDir(), 'open-decision');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(dir, 'mirror-failures.log'), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch (_error) { /* the log is a side channel; stderr already carries the detail */ }
}

// hippo's default actor is local/<git user.name>, which carries the host name on some seats and trips the leak guard.
// The mirror writes as a role; an explicit HIPPO_ACTOR still wins.
function useRoleActor() {
  if (!process.env.HIPPO_ACTOR) process.env.HIPPO_ACTOR = 'seat/open-decision';
}

// The gate (capacity ar_gate.py) tracks a decision record by the ops tag `key:card:<id>`. The card record carries it from the opening
// step; the ruling receipt (source:pm-ruling, a second record per answered card) gets the same tag in mirrorRuling. hippo front matter
// is a fixed schema (`set card|source` is refused: unknown-field), so the tag is the canonical card reference and the card record's
// body no longer repeats it. The body keeps `task:<26-char id>` per waiting task (the form the gate already reads; waiting tasks live
// in the card background). The receipt keeps a human-readable `Card: <id>` line because it is the record people open to see which
// card a ruling came from; the gate does not rely on that line.
function taskRefLines(entry) {
  return [...String(entry.background || '').matchAll(/^waiting task: ([0-9A-HJKMNP-TV-Z]{26})$/gm)].map((m) => `task:${m[1]}`).join('\n');
}

function cardTag(id) {
  const t = /^[a-z0-9:._/-]{1,55}$/.test(id) ? id : crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);
  return `card:${t}`;
}

// The store's title rule, read from the store source (crates/hippo-core/src/fields.rs valid_title): 1..=200 code points
// (chars().count()), no \r or \n anywhere, and not entirely whitespace. `hippo new` validates --title with it and refuses
// the whole record with `invalid value for \`title\`` when it fails, so a long question used to drop the card out of the
// store (mirror failure) while the local queue kept it. The mirror title is derived, never a refusal: an explicit --title
// that is already valid is used as is (the open checks keep it <= TITLE_MAX and control-free); otherwise the first sentence
// of the question (up to the first 。．.？?！!, which is KEPT — a short question keeps its question mark — or up to the
// first newline, which ends the sentence and is cut) is then cut to the cap in code points (Array.from never splits a
// surrogate pair), and the remaining control characters (the store allows none; a hand-written entry can carry them) become
// spaces, so the result can never come back empty or all-whitespace. An empty outcome falls back to the card id, which is
// always a valid title. The body keeps the full text; only the store title is shortened.
const STORE_TITLE_MAX = 200;
const STORE_TITLE_STOP = /[。．？！.?!\n\r]/;
const STORE_TITLE_CTL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;
function storeTitle(text, fallback) {
  let s = String(text === undefined || text === null ? '' : text);
  const stop = s.search(STORE_TITLE_STOP);
  // The store refuses \r and \n outright, so a newline ENDS the sentence and is cut; 。．.？?! are legal in a title and
  // are part of it, so a short question keeps its stopper (`短問題嗎？` stays `短問題嗎？`).
  if (stop >= 0) s = s[stop] === '\n' || s[stop] === '\r' ? s.slice(0, stop) : s.slice(0, stop + 1);
  s = s.replace(STORE_TITLE_CTL, ' ').trim();
  const chars = Array.from(s);
  if (chars.length > STORE_TITLE_MAX) s = chars.slice(0, STORE_TITLE_MAX).join('').trim();
  if (!s) s = String(fallback === undefined || fallback === null ? '' : fallback).replace(STORE_TITLE_CTL, ' ').trim();
  return s;
}

function mirrorCard(cwd, entry) {
  let branch = 'setup';
  let repo = cwd;
  try {
    const hippo = require('./lib/hippo');
    repo = repoTop(cwd);
    if (!fs.existsSync(path.join(repo, '.hippo', 'repo.toml'))) return;
    branch = 'detect';
    const detected = hippo.detect(repo);
    if (detected.state !== 'hippo') throw new Error(detected.reason);
    const key = cardTag(entry.id);
    const title = entry.title && !require('./lib/card-notice.js').CONTROL.test(entry.title) && Array.from(entry.title).length <= TITLE_MAX
      ? entry.title : storeTitle(entry.question, entry.id);
    const plan = { key, steps: [{ op: 'create', ref: 'root', kind: 'decision', key, not_tag: 'source:pm-ruling',
      argv: ['--title', title, '--status', 'open', '--tag', 'source:open-decision'], body: entry.question }] };
    const answer = entry.answer || entry.last_answer;
    const tasks = taskRefLines(entry);
    if (answer) plan.steps.push({ op: 'edit', id: 'root', body: `${entry.question}\n\nAnswer: ${answer}${tasks ? `\n\n${tasks}` : ''}` });
    if (isClosedEntry(entry)) plan.steps.push({ op: 'close', id: 'root', status: entry.closed_via === 'withdrawn' || entry.closed_via === 'panel_dismiss' ? 'cancelled' : 'done' });
    branch = 'execute';
    useRoleActor();
    const result = hippo.execute(repo, plan, { log: () => {} });
    if (!result.ok) throw new Error(`store write failed: ${JSON.stringify(result.error || result.reason || result).slice(0, 300)}`);
  } catch (error) {
    mirrorFailed('card', branch, repo, error);
  }
}

function mirrorRuling(cwd, entry, answer) {
  let branch = 'setup';
  let repo = cwd;
  try {
    const hippo = require('./lib/hippo');
    repo = repoTop(cwd);
    if (!fs.existsSync(path.join(repo, '.hippo', 'repo.toml'))) return;
    branch = 'detect';
    const detected = hippo.detect(repo);
    if (detected.state !== 'hippo') throw new Error(detected.reason);
    const id = answer.answer_id || entry.id;
    const token = /^[a-z0-9:._/-]{1,52}$/.test(id) ? id : crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);
    const key = `receipt:${token}`;
    const ruling = answer.answer_free_text || answer.answer || answer.answer_option;
    const tasks = taskRefLines(entry);
    const body = `${ruling}\n\nOption: ${answer.answer_option || '(none)'}\nCard: ${entry.id}${tasks ? `\n${tasks}` : ''}`;
    const plan = { key, steps: [{ op: 'create', ref: 'root', kind: 'decision', key,
      argv: ['--title', storeTitle(ruling, `receipt ${entry.id}`), '--status', 'open', '--tag', 'source:pm-ruling', '--tag', `key:${cardTag(entry.id)}`], body }] };
    branch = 'execute';
    useRoleActor();
    const result = hippo.execute(repo, plan, { log: () => {} });
    if (!result.ok) throw new Error(`store write failed: ${JSON.stringify(result.error || result.reason || result).slice(0, 300)}`);
  } catch (error) {
    mirrorFailed('ruling', branch, repo, error);
  }
}

function parseOptions(raw) {
  return raw.map((o) => {
    const at = o.indexOf('::');
    const label = (at < 0 ? o : o.slice(0, at)).trim();
    const description = at < 0 ? '' : o.slice(at + 2).trim();
    return { label, description };
  });
}

function showText(entries, { all = false, nowMs = Date.now() } = {}) {
  const n = (st) => entries.filter((e) => cardState(e) === st).length;
  // "open decisions" counts the pending questions only; awaiting_operator_action / pending_dispatch / closed cards are counted apart, never as 待決.
  // A dated card that is not yet due (dueState 'not_due') is not pending either: it is counted on its own line.
  const live = (e) => !isClosedEntry(e);
  const pending = entries.filter((e) => cardState(e) === 'open' && dueState(e, nowMs) !== 'not_due').length;
  const notDue = entries.filter((e) => live(e) && dueState(e, nowMs) === 'not_due').length;
  const out = [all ? `decisions: ${entries.length}` : `open decisions: ${pending}`];
  for (const st of ['awaiting_operator_action', 'pending_dispatch', 'verifying', ...(all ? ['closed'] : [])]) if (n(st)) out.push(`${st}: ${n(st)}`);
  if (notDue) out.push(`not yet due: ${notDue}`);
  // the first line counts pending questions only; when other live states are listed below it, say how many cards the list holds so it does not read as the total
  if (!all && entries.length > pending) out.push(`listed below: ${entries.length} (待你決定 ${pending}，其餘為待你做一步或待派工)`);
  entries.forEach((e, i) => {
    out.push('', `[${i + 1}] ${e.id}  ${e.question}`);
    const ds = live(e) ? dueState(e, nowMs) : 'none';
    if (ds === 'due') out.push(`    due now (due_at ${e.due_at})`);
    else if (ds === 'not_due') out.push(`    due ${localTime(e.due_at)} (not yet due)`);
    else if (e.due_at) out.push(`    due_at: ${e.due_at}`);
    if (e.kind === 'remind' && cardState(e) === 'open') out.push(`    reminder: answer with \`done --id ${e.id}\``);
    if (e.title) out.push(`    title: ${e.title}`);
    if (e.category) out.push(`    category: ${e.category}`);
    if (e.status && e.status !== 'open') out.push(`    status: ${e.status}`);
    const awaitingStep = e.awaiting_operator || (cardState(e) === 'awaiting_operator_action' && typeof e.question === 'string' ? e.question.trim() : '');
    if (awaitingStep) {
      const parts = String(awaitingStep).split('\n').filter((s) => s.length > 0);
      if (parts.length > 1) parts.forEach((s, k) => out.push(`    step ${k + 1}: ${s}`));
      else out.push(`    awaiting_operator: ${awaitingStep}`);
    }
    if (e.verify_text) out.push(`    verify_text: ${e.verify_text}`);
    if (e.answer) out.push(`    answer: ${e.answer}`);
    if (e.last_answer) out.push(`    last_answer: ${e.last_answer}`);
    if (isOpenEntry(e) && e.reask_at) out.push(`    reask_at: ${e.reask_at}`);
    if (reaskDue(e)) out.push('    re-ask due');
    if (e.answered_at) out.push(`    answered_at: ${e.answered_at}`);
    if (e.closed_at) out.push(`    closed_at: ${e.closed_at}`);
    if (e.closed_via) out.push(`    closed_via: ${e.closed_via}`);
    if (e.done_note) out.push(`    done_note: ${e.done_note}`);
    if (e.executor) out.push(`    executor: ${e.executor}`);
    if (e.asker) out.push(`    asker: ${e.asker}`);
    if (e.pending_dispatch_at) out.push(`    pending_dispatch_at: ${e.pending_dispatch_at}`);
    if (e.dispatched_task_id) out.push(`    dispatched_task_id: ${e.dispatched_task_id}`);
    if (e.dispatched_msg_id) out.push(`    dispatched_msg_id: ${e.dispatched_msg_id}`);
    if (e.background) out.push(`    background: ${e.background}`);
    if (Array.isArray(e.options)) e.options.forEach((o, k) => out.push(`    option ${k + 1}: ${o.label}${o.description ? ` — ${o.description}` : ''}`));
    if (e.recommendation) out.push(`    recommendation: ${e.recommendation}${e.why ? ` (${e.why})` : ''}`);
    else if (e.why) out.push(`    why: ${e.why}`);
    if (e.blocks) out.push(`    blocks: ${e.blocks}`);
    if (e.not_authorized) out.push(`    not_authorized: ${e.not_authorized}`);
    if (e.kind) out.push(`    kind: ${e.kind}`);
    if (Array.isArray(e.attachments) && e.attachments.length) out.push(`    attach: ${e.attachments.join(', ')}`);
    if (e.source) out.push(`    source: ${e.source}`);
    out.push(`    opened: ${e.opened_at}`);
  });
  return `${out.join('\n')}\n`;
}

// --target is lifted out before parse(): the flag set of parse() is pinned byte-for-byte by the frozen ask stub of the
// d0gate-v2 evaluation (hooks/tests/skill-onoff-d0gate-v2.test.sh), which must not change.
const KINDS = ['decide', 'go', 'remind', 'step', 'look'];
const TITLE_MAX = 20; // code points (Array.from), same unit as cardTitle
// --kind is lifted out the same way (same frozen-stub reason): { rest, kind } | { error }.
function takeKind(argv) {
  const i = argv.indexOf('--kind');
  if (i < 0) return { rest: argv };
  if (i + 1 >= argv.length) return { error: '--kind needs a value' };
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], kind: argv[i + 1] };
}

// --due is lifted out the same way (frozen-stub reason): { rest, due } | { error }.
function takeDue(argv) {
  const i = argv.indexOf('--due');
  if (i < 0) return { rest: argv };
  if (i + 1 >= argv.length) return { error: '--due needs a value (ISO time, or +N followed by m|h|d|w)' };
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], due: argv[i + 1] };
}

// --due value -> epoch ms, or null when it is neither +N(m|h|d|w) nor an ISO date / date-time (no offset = local time, Date.parse's rule).
const DUE_REL = /^\+(\d{1,6})([mhdw])$/;
const DUE_ISO = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/;
const DUE_UNIT_MS = { m: 60000, h: 3600000, d: 86400000, w: 604800000 };
function parseDue(raw, nowMs) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const rel = DUE_REL.exec(s);
  if (rel) return nowMs + Number(rel[1]) * DUE_UNIT_MS[rel[2]];
  if (!DUE_ISO.test(s)) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

// ISO -> "YYYY-MM-DD HH:MM +hh:mm" in this host's local time (the `show` marker of a card that is not yet due).
function localTime(iso) {
  const d = new Date(Date.parse(iso));
  if (!Number.isFinite(d.getTime())) return String(iso);
  const p = (x) => String(x).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${off >= 0 ? '+' : '-'}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

// Repeatable --attach <path-or-URL>, lifted before parse() for the same frozen-stub reason.
function takeAttach(argv) {
  const rest = [];
  const attachments = [];
  const ctl = /[\x00-\x1f\x7f]/;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--attach') {
      if (i + 1 >= argv.length) return { error: '--attach needs a path or URL' };
      const v = String(argv[i + 1]).trim();
      if (!v || ctl.test(v)) return { error: '--attach needs a non-empty path or URL without control characters' };
      attachments.push(v);
      i += 1;
    } else rest.push(argv[i]);
  }
  return { rest, attachments };
}

// close only: `--free-text <text>` takes a value there (on `open` it is a bare switch, so parse() must keep seeing it unchanged).
function takeFreeText(argv) {
  if (argv[0] !== 'close') return { rest: argv };
  const i = argv.indexOf('--free-text');
  if (i < 0) return { rest: argv };
  if (i + 1 >= argv.length) return { error: 'close --free-text needs a value' };
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], freeText: argv[i + 1] };
}

// BL cardtrail flags are lifted out like --kind/--target (parse()'s valued Set stays byte-identical to the frozen ask stub).
// -> { rest, extra: { answer, executor, asker, 'awaiting-operator', 'reask-after', from, dispatched, 'dispatched-msg', title, note, 'operator-step', all, apply } } | { error }
// operator-step is repeatable and may hold several steps separated by newlines. parse()'s valued Set stays untouched (frozen ask stub).
const EXTRA_VALUED = ['answer', 'executor', 'asker', 'awaiting-operator', 'reask-after', 'from', 'dispatched', 'dispatched-msg', 'title', 'from-request', 'note', 'look-target', 'category', 'since', 'days', 'premise-source', 'withdraw', 'by', 'closed-key', 'repeat-of', 'not-answered-before', 'not-duplicate-reason', 'supersede', 'supersede-reason', 'operator-step-none', 'scope', 'reversible', 'signals', 'not-covered-by', 'item', 'disposition', 'ref', 'evidence', 'verify', 'tier', 'hangar-path', 'cookys-path-tried', 'host', 'asset', 'action', 'token', 'device', 'location', 'screen-text', 'verification', 'task', 'rule-ref', 'assignee', 'go-ledger', 'daily-summary'];
const EXTRA_REPEAT = ['operator-step', 'not-duplicate-of', 'execution-item'];
const EXTRA_SWITCH = ['all', 'apply', 'irreversible', 'premise-inferred', 'panel-done', 'panel-dismiss', 'dry-run'];
// M8 (plan 2026-12-02-mechanize-backlog-gates#M8): identity cards must say whether the question is already covered by C-442faf8d
// (fleet-internal, reversible, no sensitive signal = the PM decides, no card). The allow-list lives in the C-442faf8d block of the file
// PM_CONSTRAINTS_FILE points at (keys allow_scope / allow_reversible / allow_signals); unreadable file or missing keys = fail closed.
const IDENTITY_SCOPES = ['fleet-internal', 'external'];
const IDENTITY_SIGNALS = ['none', 'revoke', 'public', 'money', 'own-login', 'new-login'];
function readIdentityAllowList(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
  const lines = raw.split('\n');
  const start = lines.findIndex((l) => l.includes('C-442faf8d'));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(?:#{1,6}\s|[-*]\s*\**)?\**C-[0-9a-f]{8}\b/.test(lines[i]) && !lines[i].includes('C-442faf8d')) { end = i; break; }
    if (/^#{1,6}\s/.test(lines[i])) { end = i; break; }
  }
  const block = lines.slice(start, end).join('\n');
  const pick = (k) => { const m = block.match(new RegExp(`${k}\\s*[:=]\\s*[\`'"]?([A-Za-z0-9,_-]+)`)); return m ? m[1] : null; };
  const allow = { scope: pick('allow_scope'), reversible: pick('allow_reversible'), signals: pick('allow_signals') };
  return allow.scope && allow.reversible && allow.signals ? allow : null;
}
// -> null (go on and open) | { code, message } (refuse)
function isForwardingSeat(ex) {
  const askGuard = require('../hooks/lib/ask-guard.js');
  const opener = askGuard.seatAddressOf(process.env);
  let pmConsole = false;
  try { pmConsole = require('../hooks/_shared/pm-console.js').isPmConsole(ex.cwd || process.cwd()); } catch (_e) { pmConsole = false; }
  return Boolean(opener && askGuard.memberOf(opener) !== 'pm--claude' && !pmConsole);
}

function optionRuleMessage(args) {
  const remind = args.kind === 'remind';
  const isStepKind = args.kind === 'step' || args.kind === 'look';
  if (remind) {
    if (args.option.length || args['free-text']) return 'a --kind remind card is a reminder, not a question: no --option and no --free-text (it is answered with `done --id <id>`)';
    return null;
  }
  if (isStepKind) {
    if (args.option.length) return `--kind ${args.kind} takes no --option (--question is the step text)`;
    return null;
  }
  if (args['free-text'] && args.option.length) return '--free-text and --option are mutually exclusive: a free-text card has no options';
  if (args.option.length === 1) return '--option needs at least two options';
  if (!args.option.length && !args['free-text']) return 'a decision card needs at least two --option <label>::<description>; for a question answered in typed text pass --free-text';
  return null;
}

function openPreflight(args, ex) {
  const found = [];
  if (!CATEGORIES.includes(ex.category)) {
    found.push({
      code: 7,
      message: `open-decision: ${CATEGORY_REFUSAL}（收到 ${ex.category === undefined ? '沒有 --category' : `"${ex.category}"`}；沒有寫入任何東西）`,
    });
  }
  if (ex.category === 'identity') {
    const g = identityFieldsGate(ex);
    if (g) found.push({ code: g.code, message: g.message });
  }
  if (ex['operator-step-none'] !== undefined && !ex['operator-step-none'].trim()) {
    found.push({ code: 2, message: '--operator-step-none 需要非空白理由' });
  }
  const optionMsg = optionRuleMessage(args);
  if (optionMsg) found.push({ code: 2, message: optionMsg });
  const badTitle = ex.title !== undefined && (!ex.title.trim() || Array.from(ex.title).length > TITLE_MAX || require('./lib/card-notice.js').CONTROL.test(ex.title));
  if (badTitle) {
    found.push({
      code: 2,
      message: `open-decision: refused: --title must be non-empty, free of control characters, and at most ${TITLE_MAX} characters (got ${Array.from(ex.title).length}); it is never cut for you; nothing written`,
    });
  }
  for (const k of ['executor', 'asker']) {
    if (ex[k] !== undefined && !require('./lib/fleet-decision.js').isAddress(ex[k])) {
      found.push({ code: 2, message: `--${k} "${ex[k]}" is not an address (namespace/courier/member)` });
    }
  }
  const common = found.length;
  {
    const isStepKind = args.kind === 'step' || args.kind === 'look';
    const naGiven = args['not-authorized'] !== undefined;
    const naEmpty = args['not-authorized'] === undefined || String(args['not-authorized']).trim() === '';
    const naValue = naEmpty && ex.irreversible ? 'irreversible' : args['not-authorized'];
    if (!isStepKind || naGiven) {
      const gate = checkNotAuthorized(naValue, { autonomous: false });
      if (gate && gate.code) found.push({ code: gate.code, message: gate.message });
    }
    if (!optionMsg) {
      const parsed = !isStepKind && args.option.length ? parseOptions(args.option) : null;
      const shapeErr = decideCardShapeError(Object.assign({}, args, { 'not-authorized': naValue }), badTitle ? Object.assign({}, ex, { title: '？' }) : ex, parsed);
      if (shapeErr) found.push({ code: 2, message: shapeErr });
    }
    if (['identity', 'presence'].includes(ex.category) && !text(ex['operator-step-none'])) {
      const given = (Array.isArray(ex['operator-step']) ? ex['operator-step'] : []).map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
      // --operator-step stays optional: the question is enough for a person to decide; provided steps are still checked.
      if (given.length) {
        const checked = checkOperatorSteps(given);
        if (!checked.ok) {
          for (const reason of checked.reasons) found.push({ code: 2, message: `open-decision: ${reason}` });
        }
      }
    }
    if ((ex.category === 'presence' || args.kind !== 'look') && !ex.executor) {
      found.push({ code: 2, message: 'open needs --executor <address> (namespace/courier/member)' });
    }
  }
  // A seat that forwards to the PM never reaches the checks after `common`.
  if (found.length > common && isForwardingSeat(ex)) found.length = common;
  return found;
}

function identityFieldsGate(ex) {
  const scope = ex.scope; const reversible = ex.reversible; const signalsRaw = ex.signals;
  const supplied = (v) => v !== undefined;
  const invalid = [];
  if (supplied(scope) && !IDENTITY_SCOPES.includes(scope)) invalid.push(`--scope ${IDENTITY_SCOPES.join('|')}（收到 "${scope}"）`);
  if (supplied(reversible) && !['yes', 'no'].includes(reversible)) invalid.push(`--reversible yes|no（收到 "${reversible}"）`);
  const signals = typeof signalsRaw === 'string' ? signalsRaw.split(',').map((x) => x.trim()).filter(Boolean) : [];
  if (supplied(signalsRaw) && (signals.length === 0 || signals.some((x) => !IDENTITY_SIGNALS.includes(x)) || (signals.includes('none') && signals.length > 1))) {
    invalid.push(`--signals ${IDENTITY_SIGNALS.join('|')}（逗號多值；none 不可與其他並列；收到 "${signalsRaw}"）`);
  }
  if (invalid.length > 0) return { code: 7, message: `open-decision: 拒絕開卡：category=identity 欄位無效 ${invalid.join('；')}；沒有寫入任何東西\n` };
  const nc = ex['not-covered-by'];
  if (nc !== undefined) {
    const m = /^(C-[0-9a-f]{8}):(.*)$/s.exec(String(nc));
    if (!m || !m[2].trim()) return { code: 7, message: 'open-decision: 拒絕開卡：--not-covered-by 格式是 C-442faf8d:<理由>，理由必填；沒有寫入任何東西\n' };
  }
  // --scope/--reversible/--signals stay optional: the identity question and options are enough for a person to decide.
  if (!IDENTITY_SCOPES.includes(scope) || !['yes', 'no'].includes(reversible) || signals.length === 0) return null;
  if (nc !== undefined) return null;
  const file = process.env.PM_CONSTRAINTS_FILE;
  if (!file) return null;
  const allow = readIdentityAllowList(file);
  if (allow === null) return { code: 7, message: `open-decision: 拒絕開卡：PM_CONSTRAINTS_FILE（${file}）讀不到或沒有 C-442faf8d 的 allow_scope/allow_reversible/allow_signals 三個鍵，fail closed；沒有寫入任何東西\n` };
  if (scope === allow.scope && reversible === allow.reversible && signals.join(',') === allow.signals) {
    return { code: 7, message: `open-decision: 拒絕開卡：scope=${scope}、reversible=${reversible}、signals=${allow.signals} 全在 C-442faf8d 白名單內，這類案子 PM 自己裁，不必開卡給操作員。若確定不在涵蓋範圍，加 --not-covered-by C-442faf8d:<理由> 強制開卡；沒有寫入任何東西\n` };
  }
  return null;
}
// The only seven kinds of question that go to the operator (operator rule 2026-11-15); everything else the PM decides.
const CATEGORIES = ['money', 'identity', 'presence', 'goal', 'public-release', 'unbackable-loss', 'authority'];
const CATEGORY_REFUSAL = '拒絕開卡：--category 必須是 money（錢）、identity（身分：操作員本人的登入、憑證、金鑰、scope）、presence（到場）、goal（改目標）、public-release（對外）、unbackable-loss（無備份的損失）、authority（改授權：改 grant、authority table、DOA 或某條 lane 的權限）其中之一。這件 PM 自己決定；不確定就先找 hetero 評估。';
function takeExtra(argv) {
  const rest = [];
  const extra = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const name = a.startsWith('--') ? a.slice(2) : null;
    if (name && EXTRA_REPEAT.includes(name)) {
      if (i + 1 >= argv.length) return { error: `--${name} needs a value` };
      const parts = String(argv[i + 1]).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0) return { error: `--${name} needs a non-empty value` };
      extra[name] = (extra[name] || []).concat(parts);
      i += 1;
    } else if (name && EXTRA_VALUED.includes(name)) {
      if (i + 1 >= argv.length) return { error: `--${name} needs a value` };
      extra[name] = argv[i + 1]; i += 1;
    } else if (name && EXTRA_SWITCH.includes(name)) extra[name] = true;
    else rest.push(a);
  }
  return { rest, extra };
}

function takeTarget(argv) {
  const i = argv.indexOf('--target');
  if (i < 0) return { rest: argv };
  if (i + 1 >= argv.length) return { error: '--target needs a value' };
  return { rest: [...argv.slice(0, i), ...argv.slice(i + 2)], target: argv[i + 1] };
}

// F4 claim-before-act for `close --option/--free-text`: -> { code: 0 } to go on closing, { code: 8 } to leave the card open.
function claimBeforeClose(args) {
  const open = Boolean(findCard(args.cwd, args.id));
  if (!open) return { code: 0 }; // not open: the plain close below says so
  const fd = require('./lib/fleet-decision.js');
  const pr = fd.probe();
  if (pr === 'unsupported') return { code: 0 }; // no courier on this host: today's behaviour
  if (pr === 'probe_error') {
    process.stderr.write(`open-decision: ERROR: ${args.id} NOT closed and NOT answered: could not tell whether this host has a fleet courier (\`fleet --help\` probe failed); the answer is held. Run the same close again\n`);
    return { code: 8 };
  }
  const c = fd.claim(args.id, args.option.length ? { option: args.option[0], freeText: args.closeFreeText } : { freeText: args.closeFreeText });
  if (c.outcome === 'claimed') return { code: 0, noteDropped: c.note_dropped_by_courier === true };
  if (c.outcome === 'already_answered') {
    process.stderr.write(`open-decision: ${args.id} was already answered on the console; act on that answer, not on yours, and tell the owner\n`);
    process.stdout.write(`already answered on the console: ${JSON.stringify(c.json)}\n`);
    return { code: 0 };
  }
  // exit 10 card_closed (withdrawn / closed / expired on the courier): fleet plan R4.1 says an expired card "can be answered only in-session"
  // (plan line 504) and claim exit 10 is the closed-card code (line 542), so the local ledger entry may be closed. exit 4 `unknown` is NOT
  // defined as proceed anywhere: nothing confirmed the answer, so the card stays open (exit 8 below).
  if (c.outcome === 'card_closed') {
    process.stderr.write(`open-decision: note: courier says card_closed for ${args.id}; closing the ledger entry\n`);
    return { code: 0 };
  }
  process.stderr.write(`open-decision: ERROR: ${args.id} NOT closed and NOT answered: claim ${c.outcome === 'unreachable' ? `failed, courier unreachable after ${c.attempts} attempts` : 'failed'}${c.detail ? ` (${c.detail})` : ''}; the answer is held. Tell the owner, and run the same close again once the courier is back\n`);
  return { code: 8 };
}

// Withdrawal counterpart of claimBeforeClose (only `close --withdraw`): notify the hub AFTER the local record is written.
// -> { code } the exit code for `close --withdraw` (see the header note). The local withdrawal is already in place on entry,
// except on the exit-3 revert path, where the hub has shown the operator already answered and the withdrawal must not win.
// Exit 0: hub agrees. Exit 10 (already closed on the hub): success. Exit 13 (hub not received / refused): 13, local stays withdrawn.
// Exit 9: retried inside claim(); still unreachable -> 9. Exit 3: print the console answer, revert the local write, return 3.
// Exit 4 (no such card on the hub): 0 with a note. Exit 2 (fleet too old for --withdraw) / any other error: 1, hub card may still be open.
// No fleet / no `fleet decision`: local only, 0. Probe failure: 1 (nothing can be told about the hub).
// The seat address (namespace/courier/member) of this session, via the same ask-guard resolution the
// opener check uses. '' when the session has no fleet address. Never throws.
function seatAddressForWithdraw() {
  try {
    const addr = require('../hooks/lib/ask-guard.js').seatAddressOf(process.env);
    return typeof addr === 'string' && addr.trim() ? addr.trim() : '';
  } catch (_e) { return ''; }
}

// Undo a local withdrawal after the hub says the operator already answered (exit 3): the answer wins over the
// withdrawal. `restore` is the pre-write snapshot for a fresh close, or the stored withdrawn entry for a re-run
// (the original is reconstructed from what the withdrawal preserved: withdrawn_answer + awaiting_operator).
// -> patchDecision result; never throws.
function restoreWithdrawn(file, id, restore) {
  const withdrawFields = ['closed_at', 'closed_via', 'withdraw_reason', 'withdrawn_by', 'withdrawn_actor', 'withdrawn_answer', 'reask_at'];
  const delta = {};
  if (restore.status === 'awaiting_operator_action' || restore.withdrawn_answer != null) {
    delta.status = 'awaiting_operator_action';
    delta.answer = restore.withdrawn_answer != null ? restore.withdrawn_answer : restore.answer;
  } else {
    delta.status = undefined; // absent = open, as an opened card is stored
    delta.answer = restore.answer;
  }
  for (const k of withdrawFields) delta[k] = undefined;
  return patchDecision(file, id, delta, { any: true, isOurs: (e) => isClosedEntry(e) && e.closed_via === 'withdrawn' });
}

function notifyWithdraw(args, rerun) {
  const retryLine = rerun || `close --id ${args.id} --withdraw <reason> --by <actor>`;
  const fd = require('./lib/fleet-decision.js');
  const pr = fd.probe();
  if (pr === 'unsupported') {
    process.stderr.write(`open-decision: note: no fleet decision on this host; closing the local record only, the hub card may still be open\n`);
    return { code: 0 };
  }
  if (pr === 'probe_error') {
    process.stderr.write(`open-decision: ERROR: ${args.id} 本機已撤回，中樞未確認：could not tell whether this host has a fleet courier (\`fleet --help\` probe failed). Re-run the same close to notify the hub: ${retryLine}\n`);
    return { code: 1 };
  }
  const c = fd.claim(args.id, { withdraw: true });
  if (c.outcome === 'withdrawn' || c.outcome === 'card_closed') return { code: 0 };
  if (c.outcome === 'unknown') {
    process.stderr.write(`open-decision: note: hub has no such card ${args.id}; the local record stays withdrawn\n`);
    return { code: 0 };
  }
  if (c.outcome === 'already_answered') {
    process.stderr.write(`open-decision: ${args.id} was already answered on the console; the operator's answer wins over the withdrawal, the local withdrawal is reverted, act on that answer, not on the withdrawal, and tell the owner\n`);
    process.stdout.write(`already answered on the console: ${JSON.stringify(c.json)}\n`);
    return { code: 3, revert: true };
  }
  if (c.outcome === 'hub_pending') {
    process.stderr.write(`open-decision: ERROR: ${args.id} 本機已撤回，中樞未確認：hub did not receive or refused the withdrawal${c.detail ? ` (${c.detail})` : ''}. Re-run the same close to notify the hub: ${retryLine}\n`);
    return { code: 13 };
  }
  if (c.outcome === 'unreachable') {
    process.stderr.write(`open-decision: ERROR: ${args.id} 本機已撤回，中樞未確認：withdraw claim failed, courier unreachable after ${c.attempts} attempts${c.detail ? ` (${c.detail})` : ''}. Re-run the same close once the courier is back: ${retryLine}\n`);
    return { code: 9 };
  }
  process.stderr.write(`open-decision: ERROR: ${args.id} 本機已撤回，中樞未確認：withdraw claim failed${c.detail ? ` (${c.detail})` : ''}; the hub card may still be open. Re-run the same close to notify the hub: ${retryLine}\n`);
  return { code: 1 };
}

// Relayed-answer check. No scope file, no git repo. Every non-pass path is a distinct non-zero exit (see the header).
function verifyAnswer(args) {
  const err = (m) => process.stderr.write(`open-decision: ${m}\n`);
  if (typeof args.id !== 'string' || !SAFE_ID.test(args.id)) return usage('verify needs --id <card_id>');
  if (typeof args['answer-id'] !== 'string' || !SAFE_ID.test(args['answer-id'])) return usage('verify needs --answer-id <id>');
  if (typeof args['text-file'] !== 'string') return usage('verify needs --text-file <file with the received answer text>');
  let text;
  try { text = fs.readFileSync(args['text-file'], 'utf8'); } catch (e) { return usage(`cannot read --text-file: ${e.message}`); }
  const fd = require('./lib/fleet-decision.js');
  const pr = fd.probe();
  if (pr === 'unsupported') { err('無法核實：本機 fleet 沒有 decision 指令'); return 9; }
  if (pr !== 'supported') { err('無法核實：fleet 探測失敗'); return 11; }
  // Same order as fd.verify(), but kept here so the pass line can say which call passed: a local answer passes on the first call, which carries no
  // hash, so the relayed text was NOT compared; only the second (console, hashed) call compares it.
  let v = fd.verifyOnce(args.id, args['answer-id'], null);
  let compared = false;
  if (v.outcome === 'unverified') { v = fd.verifyOnce(args.id, args['answer-id'], fd.contentSha256(text)); compared = true; }
  if (v.outcome === 'unverified') { err('核實失敗：卡片、答覆編號或內容對不上'); return 12; }
  if (v.outcome === 'unreachable') { err('無法核實：連不到 hub'); return 10; }
  if (!v.ok || v.outcome !== 'verified') { err(`無法核實：${v.detail || v.outcome}`); return 11; }
  const a = v.answer;
  const has = (x) => typeof x === 'string' && x !== '';
  if (!a || typeof a !== 'object' || (!has(a.option) && !has(a.free_text))) { err('內容未核實：hub 只證實這個答覆編號存在，內容要回原 session 確認'); return 13; }
  const head = compared ? `內容核實：${args.id} ${args['answer-id']}` : `答覆核實：${args.id} ${args['answer-id']}（轉手文字沒有比對，請只照下面 hub 存的答覆做）`;
  process.stdout.write(`${head}\n${JSON.stringify(a)}\n請照上面 hub 存的答覆做，不要照轉手的文字\n`);
  return 0;
}

// Phase-1 fleetcards: tell the program PM that a card opened or left the open state (scripts/lib/card-notice.js; PM mirror: scripts/fleet-card-mirror.js).
// Best effort and silent: no fleet binary, no courier, a refused send never changes this script's exit code or output.
function notifyPm(event, fields) {
  try { require('./lib/card-notice.js').notify(event, { ...fields, session: sessionForNotice() }); } catch (_e) { /* never fails the card */ }
}
function sessionForNotice() {
  const raw = process.env.CLAUDE_CODE_SESSION_ID;
  return raw && /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : null;
}

// `stats --since`: ISO date/time, or N followed by h|d|w (back from now). -> ms or null.
function parseSince(raw, nowMs) {
  const m = /^(\d+)([hdw])$/.exec(String(raw).trim());
  if (m) return nowMs - Number(m[1]) * { h: 3600000, d: 86400000, w: 604800000 }[m[2]];
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}
// Per-category count of the cards opened at or after sinceMs (closed ones too; one record per card id). A card with no stored category
// (opened before the category rule, or by a hook) counts as `uncategorized`, split again by who opened it (`uncategorized_by_origin`:
// the card's `origin`, `none` when it has none). Hooks set no category: none of the seven describes a mirrored question or a prompt. Patrol's weekly line reads this (`stats --since 7d --json`).
function decisionStats(files, sinceMs) {
  const counts = Object.fromEntries([...CATEGORIES, 'uncategorized'].map((c) => [c, 0]));
  const byOrigin = {};
  for (const w of pickCards(files.flatMap((file) => readFile(file, { all: true }).map((e) => ({ file, e }))))) {
    if (!((Date.parse(w.e.opened_at) || 0) >= sinceMs)) continue;
    const category = CATEGORIES.includes(w.e.category) ? w.e.category : 'uncategorized';
    counts[category] += 1;
    if (category === 'uncategorized') byOrigin[w.e.origin || 'none'] = (byOrigin[w.e.origin || 'none'] || 0) + 1;
  }
  return { schema: 'decision-stats/1', since: new Date(sinceMs).toISOString(), counts, uncategorized_by_origin: byOrigin };
}

// CLI decide-card shape only (kind absent or `decide`). `go` / `remind` / `step` / `look` skip it.
// Library openDecision() does not call this.
function countQuestionMarks(s) {
  return (String(s).match(/[？?]/g) || []).length;
}
function titleIsQuestion(title) {
  const t = String(title).trim();
  return /[？?]/.test(t) || /嗎$/.test(t);
}
function recommendationShapeError(args, options) {
  const rec = typeof args.recommendation === 'string' ? args.recommendation.trim() : '';
  const endsQ = /[？?]$/.test(rec);
  if (args['free-text']) {
    if (rec && endsQ) return '建議必須是選擇，不能是問句：--recommendation 不可以以？或 ? 結尾';
    return null;
  }
  if (!rec) return '決定卡的 --recommendation 必填，而且必須是選項之一（以某個 --option 標籤開頭），不能是問句';
  if (endsQ) return '建議必須是選擇，不能是問句：--recommendation 不可以以？或 ? 結尾';
  const labels = (options || []).map((o) => o.label);
  if (!labels.some((l) => rec.startsWith(l))) return '建議必須以某個 --option 標籤開頭（--recommendation 要是選擇，不能是另一個問題）';
  return null;
}
const PREMISE_MARK = /inferred|推算/i;
function premiseShapeError(args, ex) {
  let sourceHit = false;
  if (ex['premise-source'] !== undefined) {
    let text;
    try { text = fs.readFileSync(ex['premise-source'], 'utf8'); }
    catch (e) { return `前提檢查：讀不到 --premise-source ${ex['premise-source']}（${e.message}）`; }
    sourceHit = PREMISE_MARK.test(text);
  }
  if (!sourceHit && !ex['premise-inferred']) return null;
  const card = `${args.question || ''}\n${args.background || ''}`;
  if (!PREMISE_MARK.test(card)) return '前提檢查：來源寫了 inferred 或推算（或你帶了 --premise-inferred），--question 或 --background 也必須寫明推算或 inferred，不能把推算值寫成實測';
  return null;
}
function decideCardShapeError(args, ex, options) {
  if (!(args.kind === undefined || args.kind === 'decide')) return null;
  const n = countQuestionMarks(args.question);
  if (n !== 1) return `一張卡只問一個問題：--question 必須恰好有一個問號（？或?），目前有 ${n} 個`;
  // --title is optional; when given it must still be a question.
  if (ex.title !== undefined && !titleIsQuestion(ex.title)) return '決定卡的 --title 必須是一個問題（含？或?，或以嗎結尾）';
  const recErr = recommendationShapeError(args, options);
  if (recErr) return recErr;
  return premiseShapeError(args, ex);
}

// close --item: the external gate is the only judge. Returns an exit code to stop, or null to keep closing.
// A missing card is left to the existing not-found path (null, no gate call).
function registerCloseItem(args, ex) {
  const hit = findBest(args.cwd, args.id);
  if (!hit) return null;
  const script = process.env.PM_DECISION_GATE;
  const key = `card:${args.id}#${ex.item}`;
  const disposition = ex.disposition !== undefined ? ex.disposition : 'execute';
  const refuse = (why, gateStderr) => {
    process.stderr.write(`open-decision: decision gate refused: ${why}\n`);
    if (gateStderr) process.stderr.write(gateStderr.endsWith('\n') ? gateStderr : `${gateStderr}\n`);
    return 2;
  };
  if (!script) return refuse('PM_DECISION_GATE is unset');
  if (!fs.existsSync(script)) return refuse(`script missing: ${script}`);
  const gateArgs = [script, 'register', '--key', key, '--disposition', disposition];
  if (ex.ref !== undefined) gateArgs.push('--ref', ex.ref);
  if (ex.evidence !== undefined) gateArgs.push('--evidence', ex.evidence);
  if (ex.dispatched !== undefined) gateArgs.push('--task', ex.dispatched);
  if (ex['dispatched-msg'] !== undefined) gateArgs.push('--msg', ex['dispatched-msg']);
  if (process.env.PM_DECISION_OPS_LOG) gateArgs.push('--ops-log', process.env.PM_DECISION_OPS_LOG);
  const r = spawnSync('python3', gateArgs, { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' });
  if (r.error) return refuse(r.error.code === 'ETIMEDOUT' ? 'timeout' : r.error.message, r.stderr);
  if (r.status !== 0) return refuse(`exit ${r.status === null ? `signal ${r.signal}` : r.status}`, r.stderr);
  if (isClosedEntry(hit.entry)) {
    process.stdout.write(`registered ${key}\n`);
    return 0;
  }
  return null;
}

function tailLines(text, n = 20) {
  const raw = String(text || '');
  if (!raw) return [];
  const lines = raw.replace(/\n$/, '').split('\n');
  return lines.slice(-n);
}

function stepVerifyTimeoutMs() {
  const raw = process.env.OPEN_DECISION_STEP_VERIFY_TIMEOUT_MS;
  const n = raw === undefined || raw === '' ? 120000 : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 120000;
}

// Inspect syntax and the first command without evaluating the supplied text.
function executableStepVerify(command, cwd) {
  const syntax = spawnSync('bash', ['-n'], { input: command, cwd, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
  if (syntax.status !== 0) return false;
  const first = command.trim().replace(/^(?:[a-zA-Z_][a-zA-Z0-9_]*=[^\s]*\s+)+/, '').match(/^[^\s;|&()<>]+/);
  if (!first) return false;
  return spawnSync('bash', ['-c', 'command -v -- "$1" >/dev/null 2>&1', 'bash', first[0]], { cwd, stdio: 'ignore', timeout: 5000 }).status === 0;
}

function runStepVerify(command, cwd) {
  const at = new Date().toISOString();
  const timeout = stepVerifyTimeoutMs();
  const helper = `'use strict';
const { spawn } = require('child_process');
const timeout = Number(process.env.OD_STEP_VERIFY_TIMEOUT_MS) || 120000;
function makeTail(n) {
  const lines = [];
  let cur = '';
  const pushLine = (line) => { lines.push(line); if (lines.length > n) lines.shift(); };
  return {
    push(chunk) {
      cur += chunk.toString('utf8');
      let idx;
      while ((idx = cur.indexOf('\\n')) !== -1) {
        pushLine(cur.slice(0, idx));
        cur = cur.slice(idx + 1);
      }
      if (cur.length > 65536) cur = cur.slice(-65536);
    },
    finish() {
      if (cur) pushLine(cur);
      return lines.slice(-n);
    },
  };
}
const out = makeTail(20);
const err = makeTail(20);
const child = spawn('/bin/sh', ['-c', process.env.OD_STEP_VERIFY_CMD || ''], {
  cwd: process.env.OD_STEP_VERIFY_CWD || process.cwd(),
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let timedOut = false;
const killGroup = () => {
  try { process.kill(-child.pid, 'SIGKILL'); } catch (_e) { /* gone */ }
  try { child.kill('SIGKILL'); } catch (_e) { /* gone */ }
};
const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout);
child.stdout.on('data', (c) => { out.push(c); });
child.stderr.on('data', (c) => { err.push(c); });
child.on('error', (e) => {
  clearTimeout(timer);
  process.stdout.write(JSON.stringify({ rc: 1, stdout_tail: out.finish(), stderr_tail: [e.message], timedOut: false }));
});
child.on('close', (code) => {
  clearTimeout(timer);
  if (timedOut) killGroup();
  const rc = timedOut ? 124 : (typeof code === 'number' ? code : 1);
  const stderr_tail = err.finish();
  if (timedOut && stderr_tail.length === 0) stderr_tail.push('timeout ' + timeout + 'ms');
  process.stdout.write(JSON.stringify({ rc, stdout_tail: out.finish(), stderr_tail, timedOut }));
});
`;
  const r = spawnSync(process.execPath, ['-e', helper], {
    encoding: 'utf8',
    timeout: timeout + 5000,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
    env: {
      ...process.env,
      OD_STEP_VERIFY_CMD: String(command),
      OD_STEP_VERIFY_CWD: cwd || process.cwd(),
      OD_STEP_VERIFY_TIMEOUT_MS: String(timeout),
    },
  });
  let parsed = null;
  try { parsed = JSON.parse(String(r.stdout || '').trim() || 'null'); } catch (_e) { parsed = null; }
  let rc = 1;
  let stdout_tail = [];
  let stderr_tail = [];
  if (parsed && typeof parsed === 'object') {
    rc = parsed.timedOut ? 124 : (typeof parsed.rc === 'number' ? parsed.rc : 1);
    stdout_tail = Array.isArray(parsed.stdout_tail) ? parsed.stdout_tail : tailLines(parsed.stdout);
    stderr_tail = Array.isArray(parsed.stderr_tail) ? parsed.stderr_tail : tailLines(parsed.stderr);
  } else if (r.error && r.error.code === 'ETIMEDOUT') {
    rc = 124;
    stderr_tail = ['timeout 120s'];
  } else if (r.error) {
    stderr_tail = [r.error.message];
  } else if (typeof r.status === 'number' && r.status !== 0) {
    rc = r.status;
    stderr_tail = tailLines(r.stderr || '');
  }
  return { at, rc, stdout_tail, stderr_tail };
}

function isStepCard(e) {
  return !!e && e.kind === 'step';
}

function stepDoneEligible(e) {
  return isStepCard(e) && (isOpenEntry(e) || isAwaitingEntry(e) || isPendingDispatchEntry(e));
}

function main(argv) {
  siblingCloseSearch = false;
  // Help only in the command slot or right after it; elsewhere `--help` may be a flag's value.
  const helpAt = argv[0] && !argv[0].startsWith('-') ? 1 : 0;
  if (argv[helpAt] === '--help' || argv[helpAt] === '-h') { usage(undefined, process.stdout); return 0; }
  const kd = takeDue(argv);
  if (kd.error) return usage(kd.error);
  const kk = takeKind(kd.rest);
  if (kk.error) return usage(kk.error);
  const at = takeAttach(kk.rest);
  if (at.error) return usage(at.error);
  const ft = takeFreeText(at.rest);
  if (ft.error) return usage(ft.error);
  const tk = takeTarget(ft.rest);
  if (tk.error) return usage(tk.error);
  const xt = takeExtra(tk.rest);
  if (xt.error) return usage(xt.error);
  const args = parse(xt.rest);
  args.extra = xt.extra;
  args.attachments = at.attachments;
  if (kk.kind !== undefined) args.kind = kk.kind;
  if (ft.freeText !== undefined) args.closeFreeText = ft.freeText;
  if (args.error) return usage(args.error);
  if (tk.target !== undefined) args.target = tk.target;
  const cmd = args._[0];
  if (cmd === 'self-approve') {
    const sa = require('./lib/card-overreach.js').selfApprove(args.extra);
    if (sa.message) (sa.code === 0 ? process.stdout : process.stderr).write(`${sa.message}\n`);
    return sa.code;
  }
  siblingCloseSearch = cmd === 'close' || cmd === 'done';
  if (kd.due !== undefined && cmd !== 'open') return usage('--due is an `open` argument');
  if (args.attachments.length > 0 && cmd !== 'open') return usage('--attach is only an open argument');
  if (args.extra['not-answered-before'] !== undefined && cmd !== 'open') return usage('--not-answered-before is an `open` argument');
  if (args.extra['look-target'] !== undefined && cmd !== 'open') return usage('--look-target is only an open argument');
  if (cmd !== 'open' && args.extra['dry-run'] !== undefined) return usage('--dry-run 只用於 open');
  if (cmd !== 'open' && (args.extra['premise-source'] !== undefined || args.extra['premise-inferred'])) return usage('--premise-source 與 --premise-inferred 只用於 open');
  if (cmd === 'verify' && args._.length === 1) return verifyAnswer(args);
  if (!['open', 'close', 'done', 'show', 'list', 'dismissed', 'backfill', 'redeliver', 'due-sweep', 'stats', 'forward', 'self-approve'].includes(cmd) || (cmd === 'forward' ? args._.length > 2 : args._.length > 1)) return usage(cmd ? `bad command: ${args._.join(' ')}` : 'missing command');
  const sess = sessionRoot();
  const root = args['root-run-id'] !== undefined ? args['root-run-id'] : (process.env.AUTOPILOT_ROOT_RUN_ID || sess.root);
  if (root && (!SAFE_ROOT.test(root) || root === '.' || root === '..')) return usage('--root-run-id must match [A-Za-z0-9._-]+');
  if (args.cwd === undefined && sess.marker && ['open', 'close', 'done', 'show', 'list', 'redeliver'].includes(cmd)) {
    const mis = cardRepoMismatch(process.cwd(), sess.marker);
    if (mis && cmd === 'open') {
      if (!mis.markerRoot) { process.stderr.write(`open-decision: refused: this session's marker names repo ${mis.markerRepo} but has no repo_root, so the card cannot be routed there (cwd is ${mis.cardRepo}); pass --cwd <repo> explicitly. Nothing written.\n`); return 17; }
      args.cwd = mis.markerRoot;
      process.stderr.write(`open-decision: card routed to marker repo ${mis.markerRoot}（cwd 是 ${mis.cardRepo}）\n`);
    } else if (mis && mis.markerRoot) {
      args.cwd = mis.markerRoot;
      strayFallbackCwd = process.cwd();
    }
  }
  const sf = scopeFile(args.cwd, root);
  if (!sf) return usage('not inside a git repository');

  const ex = args.extra;
  const stray = (names) => names.find((n) => ex[n] !== undefined);
  if (cmd !== 'close') {
    for (const name of ['item', 'disposition', 'ref']) {
      if (ex[name] !== undefined) return usage(`--${name} is only a close argument`);
    }
    if (ex.evidence !== undefined && cmd !== 'done') return usage('--evidence is only a close or done argument');
  }
  if (ex.verify !== undefined && cmd !== 'open') return usage('--verify is only an open argument');
  if (cmd === 'show' || cmd === 'list') {
    if (cmd === 'list' && args.id !== undefined) return usage('list takes no --id (use `show --id <id>`)');
    const bad = stray(['answer', 'executor', 'asker', 'awaiting-operator', 'reask-after', 'operator-step', 'from', 'apply', 'dispatched', 'dispatched-msg', 'irreversible', 'from-request', 'note', 'category', 'since']);
    if (bad) return usage(`--${bad} is not a ${cmd} argument`);
    if (args.id !== undefined) { // show --id: ONE card, closed ones too
      if (!SAFE_ID.test(args.id)) return usage('show --id <id> needs a card id (see `list --all`)');
      const damaged = [];
      const hit = findBest(args.cwd, args.id, damaged);
      reportDamaged(damaged);
      if (!hit) {
        if (damaged.length) {
          process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`);
          return DAMAGED_EXIT;
        }
        if (!args.json) process.stdout.write(`no such decision: ${args.id}\n`);
        return 1;
      }
      process.stdout.write(args.json ? `${JSON.stringify({ schema: SCHEMA, decisions: [hit.entry] }, null, 2)}\n` : showText([hit.entry], { all: true }));
      return 0;
    }
    const all = ex.all === true;
    const nowMs = Date.now();
    const damaged = [];
    // Like `show --id` (findBest) and redeliverCards, the list reads the marker repo first, then the cwd
    // repo main() rerouted from (`strayFallbackCwd`), so a card stranded in either is listed; `repos_read`
    // names the repos actually walked, in read order (the panel printer's 讀的卡庫 line prints it).
    const reposRead = [];
    const noteRepo = (dir) => { const top = repoTop(dir); if (top && !reposRead.includes(top)) reposRead.push(top); };
    const primaryDir = args.cwd || process.cwd();
    let scopeFiles = projectScopeFiles(primaryDir, { all: true, damaged });
    noteRepo(primaryDir);
    if (strayFallbackCwd && path.resolve(strayFallbackCwd) !== path.resolve(primaryDir)) {
      scopeFiles = scopeFiles.concat(projectScopeFiles(strayFallbackCwd, { all: true, damaged }));
      noteRepo(strayFallbackCwd);
    }
    // Oldest first, except dated cards: due ones float to the top, not-yet-due ones sink to the bottom (scope-key.js dueRank / dueState).
    const entries = pickCards(scopeFiles.flatMap((file) => readFile(file, { all: true }).map((e) => ({ file, e })))).map((w) => w.e)
      .filter((e) => (all ? true : !isClosedEntry(e)))
      .sort((a, b) => ((reaskDue(a, nowMs) ? -1 : dueRank(a, nowMs)) - (reaskDue(b, nowMs) ? -1 : dueRank(b, nowMs))) || (Date.parse(a.opened_at) || 0) - (Date.parse(b.opened_at) || 0));
    reportDamaged(damaged);
    if (entries.length === 0) {
      if (damaged.length) {
        // Only damaged files: no "no open decision" — the damage line is the answer. --json still gets a valid body
        // (empty decisions + the damaged list) so the pane can show what is broken instead of a parse failure.
        if (args.json) process.stdout.write(`${JSON.stringify({ schema: SCHEMA, decisions: [], damaged: damaged.map((d) => ({ file: path.basename(d.file), error: d.error })), repos_read: reposRead }, null, 2)}\n`);
        return DAMAGED_EXIT;
      }
      if (!args.json) process.stdout.write(all ? 'no decision\n' : 'no open decision\n');
      return 1;
    }
    const body = { schema: SCHEMA, decisions: entries, repos_read: reposRead };
    if (damaged.length) body.damaged = damaged.map((d) => ({ file: path.basename(d.file), error: d.error }));
    process.stdout.write(args.json ? `${JSON.stringify(body, null, 2)}\n` : showText(entries, { all, nowMs }));
    return damaged.length ? DAMAGED_EXIT : 0;
  }
  if (cmd === 'dismissed') {
    if (args.id !== undefined) return usage('dismissed takes no --id');
    const bad = Object.keys(ex).find((k) => !['since', 'days'].includes(k));
    if (bad) return usage(`--${bad} is not a dismissed argument`);
    if (ex.since !== undefined && ex.days !== undefined) return usage('dismissed takes either --since or --days, not both');
    let sinceMs;
    if (ex.days !== undefined) {
      if (!/^\d+$/.test(String(ex.days)) || Number(ex.days) < 1 || Number(ex.days) > 36500) return usage('--days needs a positive whole number');
      sinceMs = Date.now() - Number(ex.days) * 24 * 60 * 60 * 1000;
    } else if (ex.since !== undefined) {
      sinceMs = Date.parse(ex.since);
      if (!Number.isFinite(sinceMs)) return usage('--since needs an ISO date or timestamp');
    } else sinceMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const damaged = [];
    const cards = pickCards(projectScopeFiles(args.cwd, { all: true, damaged }).flatMap((file) => readFile(file, { all: true }).map((e) => ({ file, e })))).map((w) => w.e)
      .filter((e) => isClosedEntry(e) && (e.answer === null || e.answer === undefined || (typeof e.answer === 'string' && !e.answer.trim()))
        && e.closed_via !== 'withdrawn' && e.closed_via !== 'panel_done' && Number.isFinite(Date.parse(e.closed_at || '')) && Date.parse(e.closed_at) >= sinceMs)
      .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at));
    reportDamaged(damaged);
    const rows = cards.map((e) => ({ id: e.id, kind: e.kind || 'unknown', closed_at: taipeiDateTime(e.closed_at), closed_via: e.closed_via || '未記錄', question: Array.from(e.question).slice(0, 60).join('') }));
    if (args.json) {
      const body = { schema: 'decision-dismissed/1', since: new Date(sinceMs).toISOString(), cards: rows };
      if (damaged.length) body.damaged = damaged.map((d) => ({ file: path.basename(d.file), error: d.error }));
      process.stdout.write(`${JSON.stringify(body, null, 2)}\n`);
    }
    else if (rows.length === 0 && !damaged.length) { process.stdout.write('no dismissed cards\n'); return 1; }
    else for (const r of rows) process.stdout.write(`${r.id} ${r.kind} ${r.closed_at} ${r.closed_via} ${r.question}\n`);
    return damaged.length ? DAMAGED_EXIT : (rows.length === 0 ? 1 : 0);
  }
  if (cmd === 'stats') {
    const badT = stray(['answer', 'executor', 'asker', 'awaiting-operator', 'from', 'apply', 'dispatched', 'dispatched-msg', 'all', 'title', 'irreversible', 'from-request', 'note', 'category']);
    if (badT) return usage(`--${badT} is not a stats argument`);
    if (args.id !== undefined) return usage('stats takes no --id');
    const sinceMs = parseSince(ex.since === undefined ? '7d' : ex.since, Date.now());
    if (sinceMs === null) return usage(`--since "${ex.since}" is neither an ISO date/time nor Nd|Nh|Nw (e.g. 7d)`);
    const damaged = [];
    const st = decisionStats(projectScopeFiles(args.cwd, { all: true, damaged }), sinceMs);
    reportDamaged(damaged);
    if (args.json) {
      if (damaged.length) st.damaged = damaged.map((d) => ({ file: path.basename(d.file), error: d.error }));
      process.stdout.write(`${JSON.stringify(st)}\n`);
    } else {
      process.stdout.write(`cards opened since ${st.since}:\n${Object.entries(st.counts).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n${Object.entries(st.uncategorized_by_origin).map(([k, v]) => `    uncategorized from ${k}: ${v}\n`).join('')}`);
    }
    return damaged.length ? DAMAGED_EXIT : 0;
  }
  if (cmd === 'due-sweep') {
    const badS = stray(['answer', 'executor', 'asker', 'awaiting-operator', 'from', 'apply', 'dispatched', 'dispatched-msg', 'all', 'title']);
    if (badS) return usage(`--${badS} is not a due-sweep argument`);
    if (args.id !== undefined) return usage('due-sweep takes no --id');
    try {
      const damaged = [];
      for (const d of dueSweep({ dir: sf.dir, projectKey: sf.scope.project_key, identity: sf.scope.repo_identity, nowMs: Date.now(), damaged })) process.stdout.write(`DUE ${d.id} ${d.title}\n`);
      reportDamaged(damaged);
    } catch (error) {
      process.stderr.write(`open-decision: due-sweep failed: ${error.message}\n`);
      return 4;
    }
    return 0; // schedule-class command: exit 0 even with a damaged file (the damage is on stderr)
  }
  if (cmd === 'done') {
    if (typeof args.id !== 'string' || !SAFE_ID.test(args.id)) return usage('done needs --id <id>');
    const badD = stray(['answer', 'executor', 'asker', 'awaiting-operator', 'from', 'apply', 'dispatched', 'dispatched-msg', 'all', 'title', 'irreversible', 'from-request']);
    if (badD) return usage(`--${badD} is not a done argument`);
    if (args.option.length || args['free-text']) return usage('done does not take --option or --free-text');
    const damaged = [];
    const hit = findCard(args.cwd, args.id, { all: true }, damaged);
    if (!hit) {
      reportDamaged(damaged);
      if (damaged.length) { process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
      process.stdout.write(`no such decision: ${args.id}\n`); return 1;
    }
    if (isClosedEntry(hit.entry)) {
      const stale = closeStaleCopies(args.cwd, args.id, hit.file, {
        closed_at: hit.entry.closed_at || new Date().toISOString(),
        ...(hit.entry.closed_via ? { closed_via: hit.entry.closed_via } : {}),
        ...(hit.entry.dispatched_task_id ? { dispatched_task_id: hit.entry.dispatched_task_id } : {}),
        ...(hit.entry.dispatched_msg_id ? { dispatched_msg_id: hit.entry.dispatched_msg_id } : {}),
        ...(hit.entry.done_note !== undefined ? { done_note: hit.entry.done_note } : {}),
        ...(hit.entry.answer !== undefined ? { answer: hit.entry.answer } : {}),
      });
      if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      process.stdout.write(`already closed: ${args.id}\n`);
      return 0;
    }
    if (isOpenEntry(hit.entry) && hit.entry.kind === 'remind') { // a reminder is answered with `done`
      const isRemind = (e) => isOpenEntry(e) && e.kind === 'remind';
      const remindPatch = { status: 'closed', closed_at: new Date().toISOString(), answer: 'done', reask_at: undefined };
      const rr = patchDecision(hit.file, args.id, remindPatch, { isOurs: isRemind });
      if (rr.status === 'error') { process.stderr.write(`open-decision: ${rr.message}\n`); return 4; }
      if (rr.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
      const stale = closeStaleCopies(args.cwd, args.id, hit.file, remindPatch);
      if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      reportRelatedCards(args.cwd, { ...hit.entry, ...remindPatch });
      notifyPm('close', { card_id: args.id, question: rr.entry.question, state: 'closed' });
      process.stdout.write(`closed ${args.id} (reminder done)\n`);
      return 0;
    }
    const note = typeof ex.note === 'string' ? ex.note.trim() : '';
    if (isStepCard(hit.entry) && isVerifyingEntry(hit.entry)) {
      process.stderr.write(`open-decision: ${args.id} is already verifying; concurrent done is refused\n`);
      return 2;
    }
    if (stepDoneEligible(hit.entry)) {
      if (isPendingDispatchEntry(hit.entry) && !note) return refusePendingDispatch(args.id);
      const evidenceArg = typeof ex.evidence === 'string' ? ex.evidence.trim() : '';
      if (ex.evidence !== undefined && !evidenceArg) return usage('done --evidence needs a non-empty path or command output summary');
      const verifyCmd = typeof hit.entry.verify === 'string' ? hit.entry.verify.trim() : '';
      if (verifyCmd && executableStepVerify(verifyCmd, args.cwd || process.cwd())) {
        // 已知限制（PM 01MA8S6R5N 裁定）：done 寫入 verifying 後若行程被中斷，卡片會停在 verifying，之後的 done 一律拒絕。人工復原：用 fleet decision 改狀態，或重開一張卡。
        const verifyingPatch = { status: 'verifying', verifying_at: new Date().toISOString(), reask_at: undefined };
        const vr = patchDecision(hit.file, args.id, verifyingPatch, { any: true, isOurs: stepDoneEligible });
        if (vr.status === 'error') { process.stderr.write(`open-decision: ${vr.message}\n`); return 4; }
        if (vr.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
        const evidence = runStepVerify(verifyCmd, args.cwd || process.cwd());
        if (evidence.rc === 0) {
          const donePatch = { status: 'closed', closed_at: new Date().toISOString(), evidence, verify_failed: undefined, verify_rc: undefined, reask_at: undefined };
          if (note) donePatch.done_note = note;
          if (isPendingDispatchEntry(hit.entry)) donePatch.closed_via = 'done_without_dispatch';
          const r = patchDecision(hit.file, args.id, donePatch, { any: true, isOurs: isVerifyingEntry });
          if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
          if (r.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
          const stale = closeStaleCopies(args.cwd, args.id, hit.file, donePatch);
          if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
          reportRelatedCards(args.cwd, { ...hit.entry, ...donePatch });
          process.stdout.write(`closed ${args.id} (operator step done)\n`);
          return 0;
        }
        const failPatch = { status: 'awaiting_operator_action', evidence, verify_failed: true, verify_rc: evidence.rc, reask_at: undefined };
        const fr = patchDecision(hit.file, args.id, failPatch, { any: true, isOurs: isVerifyingEntry });
        if (fr.status === 'error') { process.stderr.write(`open-decision: ${fr.message}\n`); return 4; }
        if (fr.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
        process.stderr.write(`open-decision: ${args.id} verify_failed rc=${evidence.rc}\n`);
        process.stdout.write(`verify_failed ${args.id} rc=${evidence.rc}\n`);
        return 2;
      }
      if (!evidenceArg) {
        reportRelatedCards(args.cwd, hit.entry);
        process.stderr.write(`open-decision: ${args.id} 是步驟卡且沒有 --verify：done 必須帶 --evidence <路徑或命令輸出摘要>，要附機器證據（新 log、rc、服務狀態）\n`);
        return 2;
      }
      const donePatch = { status: 'closed', closed_at: new Date().toISOString(), reask_at: undefined };
      if (verifyCmd) { donePatch.verify_text = verifyCmd; donePatch.verify = undefined; }
      if (evidenceArg) donePatch.evidence = evidenceArg;
      if (note) donePatch.done_note = note;
      if (isPendingDispatchEntry(hit.entry)) donePatch.closed_via = 'done_without_dispatch';
      const r = patchDecision(hit.file, args.id, donePatch, { any: true, isOurs: stepDoneEligible });
      if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
      if (r.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
      const stale = closeStaleCopies(args.cwd, args.id, hit.file, donePatch);
      if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      reportRelatedCards(args.cwd, { ...hit.entry, ...donePatch });
      process.stdout.write(`closed ${args.id} (operator step done)\n`);
      return 0;
    }
    if (isPendingDispatchEntry(hit.entry)) {
      if (!note) return refusePendingDispatch(args.id);
      const pdPatch = { status: 'closed', closed_at: new Date().toISOString(), closed_via: 'done_without_dispatch', done_note: note, reask_at: undefined };
      const r = patchDecision(hit.file, args.id, pdPatch, { any: true, isOurs: isPendingDispatchEntry });
      if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
      if (r.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
      const stale = closeStaleCopies(args.cwd, args.id, hit.file, pdPatch);
      if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      reportRelatedCards(args.cwd, { ...hit.entry, ...pdPatch });
      process.stdout.write(`closed ${args.id} (done without dispatch)\n`);
      return 0;
    }
    if (!isAwaitingEntry(hit.entry)) return usage(`${args.id} is open, not awaiting_operator_action; \`done\` only ends that state (answer the card with \`close --answer\`)`);
    if (ex.note !== undefined && !note) return usage('done --note needs non-empty <evidence>');
    const donePatch = { status: 'closed', closed_at: new Date().toISOString() };
    if (note) donePatch.done_note = note;
    const r = patchDecision(hit.file, args.id, { ...donePatch, reask_at: undefined }, { any: true, isOurs: isAwaitingEntry });
    if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
    if (r.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
    const stale = closeStaleCopies(args.cwd, args.id, hit.file, donePatch);
    if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
    reportRelatedCards(args.cwd, { ...hit.entry, ...donePatch });
    process.stdout.write(`closed ${args.id} (operator step done)\n`);
    return 0;
  }
  if (cmd === 'backfill') return backfill(args, sf, root || null);
  if (cmd === 'forward') return forwardCommand(args);
  if (cmd === 'redeliver') {
    const badR = stray(['answer', 'executor', 'asker', 'awaiting-operator', 'reask-after', 'operator-step', 'from', 'apply', 'dispatched', 'dispatched-msg', 'all', 'irreversible', 'from-request', 'note']);
    if (badR) return usage(`--${badR} is not a redeliver argument`);
    if (args.id !== undefined && !SAFE_ID.test(args.id)) return usage('redeliver --id <id> needs a card id');
    if (args.classify) return classifyUndelivered(args);
    return redeliver(args);
  }
  if (cmd === 'close') {
    if (typeof args.id !== 'string' || !SAFE_ID.test(args.id)) return usage('close needs --id <id> (see `show`)');
    const bad = stray(['all', 'apply', 'from', 'irreversible', 'from-request', 'note']);
    if (bad) return usage(`--${bad} is not a close argument`);
    if (ex.item === undefined && (ex.disposition !== undefined || ex.ref !== undefined || ex.evidence !== undefined)) return usage('--disposition, --ref and --evidence need --item');
    if (ex.item !== undefined) {
      const registered = registerCloseItem(args, ex);
      if (registered !== null) return registered;
    }
    if (ex.dispatched !== undefined || ex['dispatched-msg'] !== undefined) return markDispatched(args, ex);
    const panelAction = ex['panel-done'] === true ? 'panel_done' : ex['panel-dismiss'] === true ? 'panel_dismiss' : null;
    if (ex['panel-done'] === true && ex['panel-dismiss'] === true) return usage('--panel-done and --panel-dismiss are mutually exclusive');
    if (panelAction !== null) {
      if (typeof ex['closed-key'] !== 'string' || !ex['closed-key'].trim()) return usage('panel close needs --closed-key <key-or-button>');
      if (ex.answer !== undefined || args.option.length || args.closeFreeText !== undefined || ex.withdraw !== undefined || ex.executor !== undefined || ex.asker !== undefined) return usage('panel close cannot be combined with answer or withdrawal arguments');
      const damaged = [];
      const foundPanel = findCard(args.cwd, args.id, { live: true }, damaged);
      if (!foundPanel || !isOpenEntry(foundPanel.entry)) {
        if (!foundPanel && damaged.length) { reportDamaged(damaged); process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
        process.stdout.write(`not open: ${args.id}\n`); return 0;
      }
      if (isAwaitingEntry(foundPanel.entry) || isPendingDispatchEntry(foundPanel.entry)) return usage(`${args.id} is not an open panel card`);
      if (panelAction === 'panel_done' && !['step', 'look'].includes(foundPanel.entry.kind)) return usage('--panel-done is only valid for step/look cards');
      if (panelAction === 'panel_dismiss' && !['step', 'look'].includes(foundPanel.entry.kind)) return usage('--panel-dismiss is only valid for step/look cards');
      const panelPatch = { status: 'closed', closed_at: new Date().toISOString(), closed_via: panelAction, closed_key: ex['closed-key'].trim(), answer: panelAction === 'panel_done' ? '做完了' : null, reask_at: undefined };
      const panelResult = patchDecision(foundPanel.file, args.id, panelPatch);
      if (panelResult.status === 'error') { process.stderr.write(`open-decision: ${panelResult.message}\n`); return 4; }
      if (panelResult.status === 'absent') { process.stdout.write(`not open: ${args.id}\n`); return 0; }
      const panelStale = closeStaleCopies(args.cwd, args.id, foundPanel.file, panelPatch);
      if (panelStale.status === 'error') { process.stderr.write(`open-decision: ${panelStale.message}\n`); return 4; }
      reportRelatedCards(args.cwd, { ...foundPanel.entry, ...panelPatch });
      process.stdout.write(`closed ${args.id}\n`);
      return 0;
    }
    const viaOption = args.option.length > 0 || args.closeFreeText !== undefined;
    if (args.option.length > 1) return usage('close takes one --option <label>, optionally with --free-text <note>, or one --free-text <text>');
    if (ex['operator-step'] !== undefined) return usage('--operator-step belongs to `open`, not close');
    if (ex.withdraw !== undefined && (typeof ex.withdraw !== 'string' || !ex.withdraw.trim())) return usage('close --withdraw needs a non-blank reason');
    if (ex.withdraw !== undefined && ex.by !== undefined && !String(ex.by).trim()) return usage('--by must be non-blank');
    if (ex.withdraw !== undefined && (ex.answer !== undefined || viaOption || ex.executor !== undefined || ex.asker !== undefined || ex['awaiting-operator'] !== undefined || ex['reask-after'] !== undefined || ex.by !== undefined && !String(ex.by).trim())) return usage('--withdraw <reason> cannot be combined with answer options, and --by must be non-blank');
    if (ex.withdraw === undefined && ex.by !== undefined) return usage('--by is only valid with --withdraw <reason>');
    if (ex.answer !== undefined && (viaOption || !ex.answer.trim())) return usage('close --answer <text> is the whole answer: not with --option/--free-text, and not empty');
    if (ex.answer === undefined && !viaOption && (ex['awaiting-operator'] !== undefined || ex.executor !== undefined || ex.asker !== undefined || ex['reask-after'] !== undefined)) return usage('--executor/--asker/--awaiting-operator/--reask-after belong to `close --answer <text>`');
    if (ex['awaiting-operator'] !== undefined && !ex['awaiting-operator'].trim()) return usage('--awaiting-operator needs the step the operator must do');
    const reaskParsed = parseReaskAfter(ex['reask-after']);
    if (reaskParsed.error) return usage(reaskParsed.error);
    for (const k of ['executor', 'asker']) if (ex[k] !== undefined && !require('./lib/fleet-decision.js').isAddress(ex[k])) return usage(`--${k} "${ex[k]}" is not an address (namespace/courier/member)`);
    const damaged = [];
    const found = findCard(args.cwd, args.id, { live: true }, damaged);
    reportDamaged(damaged); // damage is visible on stderr whether the target was found or not; a found card proceeds unchanged
    if (found && isAwaitingEntry(found.entry) && ex.withdraw === undefined) return usage(`${args.id} is awaiting_operator_action: the operator's step ends it (\`done --id ${args.id}\`), not close`);
    if (found && isPendingDispatchEntry(found.entry)) return refusePendingDispatch(args.id);
    if (ex.answer === undefined && !viaOption && ex.withdraw === undefined) return usage(`no answer supplied; use \`close --id ${args.id} --withdraw <reason> --by <actor>\``);
    if (!found && ex.withdraw === undefined && ex.answer === undefined && !viaOption) {
      if (damaged.length) { process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
      process.stdout.write(`not open: ${args.id}\n`); return 0;
    }
    let noteDropped = false;
    const answerText = ex.answer !== undefined ? ex.answer : (args.option.length ? args.option[0] : (args.closeFreeText !== undefined ? args.closeFreeText : null));
    if (ex.withdraw !== undefined) {
      const actor = (ex.by || sessionForNotice() || '').trim();
      if (!actor) return usage('withdrawal needs --by <actor> or a session actor');
      const rerun = `close --id ${args.id} --withdraw ${JSON.stringify(ex.withdraw.trim())} --by ${JSON.stringify(actor)}`;
      // Already withdrawn locally: re-send the hub notice only, keep the stored withdrawal fields untouched.
      const prior = findBest(args.cwd, args.id);
      const hasLiveCopy = projectScopeFiles(args.cwd, { all: true }).some((file) => readFile(file, { all: true }).some((e) => e.id === args.id && !isClosedEntry(e)));
      if (prior && !found && !hasLiveCopy && isClosedEntry(prior.entry) && prior.entry.closed_via === 'withdrawn') {
        const g = notifyWithdraw(args, rerun);
        if (g.revert) {
          const restored = restoreWithdrawn(prior.file, args.id, prior.entry);
          if (restored.status === 'error') process.stderr.write(`open-decision: ${restored.message}\n`);
        }
        if (g.code !== 0) return g.code;
        process.stdout.write(`withdrawn ${args.id}\n`);
        return 0;
      }
      if (!found || !(isOpenEntry(found.entry) || isAwaitingEntry(found.entry))) {
        if (!found && damaged.length) { process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
        process.stdout.write(`not open: ${args.id}\n`); return 0;
      }
      // Local first, hub second: write the withdrawal, then notify. The hub outcome never un-writes it
      // (except the exit-3 revert below, where the operator's answer already exists on the hub).
      const before = { ...found.entry };
      const seat = seatAddressForWithdraw();
      const withdrawPatch = { status: 'closed', closed_at: new Date().toISOString(), answer: null, closed_via: 'withdrawn', withdraw_reason: ex.withdraw.trim(), withdrawn_by: seat || actor, ...(seat ? { withdrawn_actor: actor } : {}), ...(found.entry.answer != null ? { withdrawn_answer: found.entry.answer } : {}), reask_at: undefined };
      const r = patchDecision(found.file, args.id, withdrawPatch, { any: true, isOurs: (e) => isOpenEntry(e) || isAwaitingEntry(e) });
      if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
      if (r.status === 'absent') { process.stdout.write(`not open: ${args.id}\n`); return 0; }
      const stale = closeStaleCopies(args.cwd, args.id, found.file, withdrawPatch);
      if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      const g = notifyWithdraw(args, rerun);
      if (g.revert) {
        const restored = restoreWithdrawn(found.file, args.id, before);
        if (restored.status === 'error') process.stderr.write(`open-decision: ${restored.message}\n`);
        return 3;
      }
      reportRelatedCards(args.cwd, { ...found.entry, ...withdrawPatch });
      notifyPm('close', { card_id: args.id, question: r.entry.question, state: 'closed' });
      if (g.code !== 0) return g.code;
      process.stdout.write(`withdrawn ${args.id}\n`);
      return 0;
    }
    if (answerText !== null && isDeclineAnswer(answerText)) {
      if (!found || !isOpenEntry(found.entry)) {
        if (!found && damaged.length) { process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
        process.stdout.write(`not open: ${args.id}\n`); return 0;
      }
      const r = recordDecline(found.file, args.id, answerText, reaskParsed.ms);
      if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
      if (r.status === 'absent') { process.stdout.write(`not open: ${args.id}\n`); return 0; }
      process.stdout.write(`still open ${args.id} reask_at=${r.reask_at}\n`);
      return 0;
    }
    if (viaOption) {
      const g = claimBeforeClose(args);
      if (g.code !== 0) return g.code;
      noteDropped = g.noteDropped === true;
    }
    if (!found || !isOpenEntry(found.entry)) {
      if (!found && damaged.length) { process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
      if (answerText === null) {
        const winner = findBest(args.cwd, args.id);
        if (winner && isClosedEntry(winner.entry)) {
          const stale = closeStaleCopies(args.cwd, args.id, winner.file, {
            closed_at: winner.entry.closed_at || new Date().toISOString(),
            ...(winner.entry.closed_via ? { closed_via: winner.entry.closed_via } : {}),
            ...(winner.entry.dispatched_task_id ? { dispatched_task_id: winner.entry.dispatched_task_id } : {}),
            ...(winner.entry.dispatched_msg_id ? { dispatched_msg_id: winner.entry.dispatched_msg_id } : {}),
            ...(winner.entry.done_note !== undefined ? { done_note: winner.entry.done_note } : {}),
            ...(winner.entry.answer !== undefined ? { answer: winner.entry.answer } : {}),
          });
          if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
        }
      }
      process.stdout.write(`not open: ${args.id}\n`);
      return 0;
    }
    const executor = ex.executor || (found && found.entry.executor) || null;
    const asker = ex.asker || (found && found.entry.asker) || null;
    const now = new Date().toISOString();
    const awaitingText = answerText !== null ? awaitingTextFor(found && found.entry, ex['awaiting-operator']) : null;
    const awaiting = awaitingText !== null;
    const parked = !awaiting && answerText !== null && !!executor; // answered with an executor: the caller still has to dispatch
    const patch = awaiting
      ? { status: 'awaiting_operator_action', answered_at: now, answer: answerText, awaiting_operator: awaitingText, reask_at: undefined }
      : (parked ? { status: 'pending_dispatch', pending_dispatch_at: now, answer: answerText, reask_at: undefined } : { status: 'closed', closed_at: now, answer: answerText, reask_at: undefined });
    if (args.option.length && args.closeFreeText) { patch.answer_free_text = args.closeFreeText; if (noteDropped) patch.free_text_source = 'local'; } // the note beside an option is never lost; local when the courier kept only the option
    if (executor && answerText !== null) patch.executor = executor;
    if (asker && answerText !== null) patch.asker = asker;
    const r = patchDecision(found.file, args.id, patch);
    if (r.status === 'updated') r.file = found.file;
    if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
    if (r.status === 'absent') { process.stdout.write(`not open: ${args.id}\n`); return 0; }
    if (patch.status === 'closed') {
      const stale = closeStaleCopies(args.cwd, args.id, found.file, patch);
      if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      reportRelatedCards(args.cwd, { ...found.entry, ...patch });
    }
    notifyPm('close', { card_id: args.id, question: r.entry.question, state: patch.status });
    if (answerText !== null && executor && (awaiting || parked)) {
      process.stdout.write(`${JSON.stringify(dispatchPacket({ id: args.id, question: r.entry.question, answer: answerText, executor, asker, awaiting: awaiting ? patch.awaiting_operator : null, status: patch.status, at: now }))}\n`);
      return 0;
    }
    process.stdout.write(awaiting ? `awaiting_operator_action ${args.id}\n` : `closed ${args.id}\n`);
    if (answerText !== null && !executor) process.stdout.write(`警告：${args.id} 沒有 executor，不會派工（開卡時沒帶 --executor，close 也沒帶）\n`);
    return 0;
  }

  // open
  if (args['waiting-task'].some((id) => !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) return usage('--waiting-task needs a 26-character uppercase Crockford base32 task id');
  if (typeof args.question !== 'string' || !args.question.trim()) return usage('open needs a non-empty --question');
  const overreach = require('./lib/card-overreach.js').preOpenOverreach(args, ex);
  if (overreach) { const [first, ...rest] = overreach.message.split('\n'); process.stderr.write(`${[`${first}；--not-authorized 合法值：${boundaryList()}`, ...rest].join('\n')}\n`); return overreach.code; } // OVERREACH_TIER_GATE
  const found = openPreflight(args, ex);
  if (found.length >= 2) {
    process.stderr.write(`open-decision: ${found.length} 個問題一次列齊，全部修好再開卡；沒有寫入任何東西\n`);
    for (let i = 0; i < found.length; i++) process.stderr.write(`${i + 1}. ${String(found[i].message).replace(/\n+$/, '')}\n`);
    return found[0].code;
  }
  if (ex['repeat-of'] !== undefined && !SAFE_ID.test(ex['repeat-of'])) return usage('--repeat-of needs a card id');
  let repeat = null;
  if (ex['repeat-of'] !== undefined) {
    const prior = findBest(args.cwd, ex['repeat-of']);
    if (!prior || !isClosedEntry(prior.entry) || (prior.entry.answer !== null && prior.entry.answer !== undefined) || !Number.isFinite(Date.parse(prior.entry.closed_at || ''))) return usage(`--repeat-of ${ex['repeat-of']} needs an existing closed card with no answer`);
    repeat = repeatDetails(args.cwd, prior.entry);
  } else {
    const automatic = findRecentRepeat(args.cwd, args.question, ex.executor, Date.now());
    if (automatic !== null) {
      repeat = repeatDetails(args.cwd, automatic);
      process.stderr.write(`repeat-of ${automatic.id} (第 ${repeat.repeat_n} 次)\n`);
    }
  }
  const questionText = repeat === null ? args.question : withRepeatSuffix(args.question, repeat.repeat_n);
  const originalBackground = repeat === null ? args.background : [repeatContext(repeat.entry, repeat), text(args.background)].filter(Boolean).join('\n');
  const backgroundText = args['waiting-task'].length ? [originalBackground, ...args['waiting-task'].map((id) => `waiting task: ${id}`)].filter(Boolean).join('\n') : originalBackground;
  if (args.kind !== undefined && !KINDS.includes(args.kind)) { process.stderr.write(`open-decision: refused: --kind must be one of ${KINDS.join(' | ')} (got "${args.kind}"); nothing written\n`); return 7; }
  if (!CATEGORIES.includes(args.extra.category)) { process.stderr.write(`open-decision: ${CATEGORY_REFUSAL}（收到 ${args.extra.category === undefined ? '沒有 --category' : `"${args.extra.category}"`}；沒有寫入任何東西）\n`); return 7; }
  if (ex.category === 'identity') { const g = identityFieldsGate(ex); if (g) { process.stderr.write(g.message); return g.code; } }
  if (ex['operator-step-none'] !== undefined && !ex['operator-step-none'].trim()) return usage('--operator-step-none 需要非空白理由');
  const remind = args.kind === 'remind';
  const isStepKind = args.kind === 'step' || args.kind === 'look';
  const duplicateOverrides = Array.isArray(ex['not-duplicate-of']) ? ex['not-duplicate-of'] : [];
  if (duplicateOverrides.some((id) => !SAFE_ID.test(id))) return usage('--not-duplicate-of needs a card id');
  if (duplicateOverrides.length && (typeof ex['not-duplicate-reason'] !== 'string' || !ex['not-duplicate-reason'].trim())) return usage('--not-duplicate-of requires a non-empty --not-duplicate-reason');
  if (!duplicateOverrides.length && ex['not-duplicate-reason'] !== undefined) return usage('--not-duplicate-reason requires --not-duplicate-of <id>');
  if (ex.supersede !== undefined && !SAFE_ID.test(ex.supersede)) return usage('--supersede needs a card id');
  if (ex.supersede !== undefined && (typeof ex['supersede-reason'] !== 'string' || !ex['supersede-reason'].trim())) return usage('--supersede requires a non-empty --supersede-reason');
  if (ex.supersede === undefined && ex['supersede-reason'] !== undefined) return usage('--supersede-reason requires --supersede <id>');
  if (remind) {
    if (args.option.length || args['free-text']) return usage('a --kind remind card is a reminder, not a question: no --option and no --free-text (it is answered with `done --id <id>`)');
  } else if (isStepKind) {
    if (args.option.length) return usage(`--kind ${args.kind} takes no --option (--question is the step text)`);
  } else {
    if (args['free-text'] && args.option.length) return usage('--free-text and --option are mutually exclusive: a free-text card has no options');
    if (args.option.length === 1) return usage('--option needs at least two options');
    if (!args.option.length && !args['free-text']) return usage('a decision card needs at least two --option <label>::<description>; for a question answered in typed text pass --free-text');
  }
  let dueAt = null;
  if (kd.due !== undefined) {
    const ms = parseDue(kd.due, Date.now());
    if (ms === null) return usage(`--due "${kd.due}" is neither an ISO date/time (e.g. 2026-11-14T09:00:00Z) nor +N followed by m|h|d|w (e.g. +4h, +1d); nothing written`);
    dueAt = new Date(ms).toISOString();
  }
  const bad = ['answer', 'awaiting-operator', 'reask-after', 'from', 'all', 'apply', 'dispatched', 'dispatched-msg', 'note'].find((n) => ex[n] !== undefined);
  if (bad) return usage(`--${bad} is not an open argument`);
  if (ex.verify !== undefined) {
    if (args.kind !== 'step') return usage('--verify is only valid with --kind step');
    if (!String(ex.verify).trim()) return usage('--verify needs a non-empty command');
  }
  let lookTarget = null;
  if (ex['look-target'] !== undefined) {
    if (args.kind !== 'look') return usage('--look-target requires --kind look');
    try { lookTarget = JSON.parse(ex['look-target']); } catch (_e) { return usage('--look-target must be valid JSON'); }
    if (!lookTarget || typeof lookTarget !== 'object' || Array.isArray(lookTarget)) return usage('--look-target must be a JSON object');
  }
  if (ex.title !== undefined && (!ex.title.trim() || Array.from(ex.title).length > TITLE_MAX || require('./lib/card-notice.js').CONTROL.test(ex.title))) { process.stderr.write(`open-decision: refused: --title must be non-empty, free of control characters, and at most ${TITLE_MAX} characters (got ${Array.from(ex.title).length}); it is never cut for you; nothing written\n`); return 2; }
  for (const k of ['executor', 'asker']) if (ex[k] !== undefined && !require('./lib/fleet-decision.js').isAddress(ex[k])) return usage(`--${k} "${ex[k]}" is not an address (namespace/courier/member)`);
  const options = !isStepKind && args.option.length ? parseOptions(args.option) : null;
  if (options && options.some((o) => !o.label)) return usage('--option labels must be non-empty');
  if (args.target !== undefined) {
    const t = checkTarget(path.resolve(args.cwd || process.cwd()), args['doa-role'] || 'manager', args['doa-tier'] || 'sonnet', args.target);
    if (t.refused) { process.stderr.write(`open-decision: refused: ${t.refused}\n`); return 6; }
  }
  const operatorSteps = Array.isArray(ex['operator-step']) ? ex['operator-step'] : [];
  const aliasErr = applyIrreversibleAlias(args, ex);
  if (aliasErr) return usage(aliasErr);
  if (ex['from-request'] !== undefined && !/^r-[0-9a-f]{8}$/.test(String(ex['from-request']))) return usage('--from-request needs an id r- plus 8 hex');
  const fromRequestAddr = ex['from-request'] !== undefined ? fleetWhoami() : null;
  // Lane seats send the request to PM; only PM opens an operator card.
  // The seat is the session's own fleet address (hooks/lib/ask-guard.js resolveSeat: FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS, else
  // `fleet whoami --session`); no seat = the operator's own session or a host without fleet: open as before.
  const recallGate = () => {
    const nab = ex['not-answered-before'];
    if (nab !== undefined && !String(nab).trim()) return usage('--not-answered-before needs a non-empty reason (why this differs from the answered question)');
    const dr = require('./lib/decision-recall.js');
    if (!dr.enabled(process.env)) return null;
    const rc = dr.recall([questionText, backgroundText].filter(Boolean).join('\n'), { env: process.env });
    for (const w of dr.warnings(rc.notes)) process.stderr.write(`open-decision: decision-recall: ${w}\n`);
    if (rc.hits.length && nab === undefined) {
      process.stderr.write(`open-decision: refused: 已有相似的已答覆，不要再問操作員；照它執行。真的不同請加 --not-answered-before "<為何不同>"。沒有寫入任何東西。\n${rc.hits.map((h) => `  ${dr.describe(h)} (score ${h.score})`).join('\n')}\n`);
      return 16;
    }
    if (rc.hits.length) process.stderr.write(`open-decision: audit: --not-answered-before "${nab}"; similar answered: ${rc.hits.map((h) => `${h.card_id || h.ref}${h.answer_id ? `/${h.answer_id}` : ''}`).join(', ')}\n`);
    return null;
  };
  if (isForwardingSeat(ex)) {
    const message = ['[操作員決定]', `question: ${questionText}`, `background: ${backgroundText || ''}`,
      `options: ${options ? options.map((o) => `${o.label}::${o.description}`).join(' | ') : ''}`,
      `recommendation: ${args.recommendation || ''}`, `why: ${args.why || ''}`, `category: ${ex.category}`,
      `executor: ${ex.executor || ''}`, `not-authorized: ${args['not-authorized'] || ''}`, `kind: ${args.kind || 'decide'}`].join('\n');
    const forwardRecall = recallGate();
    if (forwardRecall !== null) return forwardRecall;
    if (args.extra['dry-run'] !== undefined) {
      process.stdout.write('dry-run: ok（會轉送 PM；沒有寫入、沒有送出任何東西）\n');
      return 0;
    }
    const { pmAddress, MISSING } = require('./lib/pm-address.js');
    const pmSeat = pmAddress();
    if (!pmSeat) { process.stderr.write(`open-decision: forwarding to PM failed: ${MISSING}\n`); return 8; }
    const sent = sendFleet(pmSeat, message);
    if (!sent.ok) { process.stderr.write(`open-decision: forwarding to PM failed: ${sent.error}\n`); return 8; }
    process.stdout.write(`${JSON.stringify({ forwarded_to_pm: true, message_id: sent.message_id, hint: 'set your fleet task to waiting_on_operator <message_id>' })}\n`);
    return 0;
  }
  let routed = null;
    const naId = notAuthorizedBoundaryId(args['not-authorized']);
    if (operatorSteps.length === 0 && OPERATOR_STEP_HINT_IDS.has(naId)) {
      process.stderr.write(`open-decision: warning: --not-authorized ${naId} usually still needs the operator after the answer; pass --operator-step <text>\n`);
    }
  if (!isStepKind || args['not-authorized'] !== undefined) {
    const gate = checkNotAuthorized(args['not-authorized'], { cwd: path.resolve(args.cwd || process.cwd()), role: args['doa-role'] || 'manager', tier: args['doa-tier'] || 'sonnet', autonomous: isAutonomous() });
    if (gate.code === 2) return usage(gate.message);
    if (gate.code === 3) { process.stderr.write(`open-decision: refused: ${gate.message}\n`); return 3; }
    if (gate.warning) process.stderr.write(`open-decision: warning: ${gate.warning}\n`);
    routed = roleGate({ not_authorized: args['not-authorized'], kind: args.kind });
    if (routed && routed.code === 4) { process.stderr.write(`open-decision: ${routed.message}\n`); return 4; }
  }
  const shapeErr = decideCardShapeError(args, ex, options);
  if (shapeErr) return usage(shapeErr); // DECIDE_CARD_SHAPE
  // Ask-before-asking: an equal question may already have an operator answer (fleet cards, PM ledger, hippo records).
  const nab = ex['not-answered-before'];
  const recallCode = recallGate();
  if (recallCode !== null) return recallCode;
  const r = openDecision({
    cwd: args.cwd || process.cwd(), root: root || null, session: sess.session, question: questionText, background: [backgroundText, nab !== undefined && String(nab).trim() ? `not-answered-before: ${String(nab).trim()}` : '', ex.category === 'identity' && (ex.scope || ex.reversible || ex.signals) ? `identity: scope=${ex.scope || ''} reversible=${ex.reversible || ''} signals=${ex.signals || ''}` : '', ex['not-covered-by'] !== undefined ? `not-covered-by: ${String(ex['not-covered-by']).trim()}` : ''].filter(Boolean).join('\n') || backgroundText,
    options, recommendation: args.recommendation, why: args.why, blocks: args.blocks, not_authorized: args['not-authorized'], source: args.source, kind: args.kind, category: ex.category, executor: ex.executor, asker: ex.asker, title: ex.title, due_at: dueAt,
    from_request: ex['from-request'], from_request_addr: fromRequestAddr, attachments: args.attachments, look_target: lookTarget,
    operator_steps: operatorSteps, operator_step_none: ex['operator-step-none'], verify: ex.verify, repeat_of: repeat === null ? undefined : repeat.entry.id, repeat_n: repeat === null ? undefined : repeat.repeat_n,
    not_duplicate_of: duplicateOverrides, not_duplicate_reason: ex['not-duplicate-reason'], supersede: ex.supersede, supersede_reason: ex['supersede-reason'], reject_duplicates: true, require_executor: true,
    dry_run: args.extra['dry-run'] !== undefined,
    doa_role: args['doa-role'], doa_tier: args['doa-tier'], // BL-0320: the library gate inside openDecision must judge with the same role/tier the CLI gate above used
  });
  if (r.status === 'operator_step_refused') { r.reasons.forEach((reason) => process.stderr.write(reason.startsWith('open-decision:') ? `${reason}\n` : `open-decision: ${reason}\n`)); return 2; }
  if (r.status === 'answered_duplicate') {
    const a = r.answered;
    process.stderr.write(`拒絕開卡：已有已答卡 ${a.id}（status=${a.status}, closed_at=${a.closed_at || 'null'}, answer=${a.answer ?? 'null'}）。若要重開請加 --supersede ${a.id} --supersede-reason <理由>\n`);
    if (args.json) process.stdout.write(`${JSON.stringify({ ok: false, error: 'answered_duplicate', id: a.id, status: a.status, answer: a.answer, closed_at: a.closed_at })}\n`);
    return 15;
  }
  if (r.status === 'duplicate') {
    const d = r.duplicate;
    process.stderr.write(`拒絕開卡：已有 ${d.id}（${d.title || String(args.question).slice(0, 20)}），請在那張卡上補充。真的不同請加 --not-duplicate-of ${d.id} --not-duplicate-reason <理由>\n`);
    return 14;
  }
  if (r.status === 'missing_executor') {
    if (r.specific) process.stderr.write('拒絕開卡：presence 類和 step 卡都必須帶 --executor <address>；PM 自己執行也要填 PM 的地址。沒有寫入任何東西。\n');
    return usage(r.specific ? 'open needs --executor <address> (namespace/courier/member)' : 'open needs --executor <address> (namespace/courier/member): the program delivers the operator\'s answer to it; a card the PM handles itself names the PM address');
  }
  if (r.status === 'ok' && r.dry_run) {
    process.stdout.write(args.json ? `${JSON.stringify({ ok: true, dry_run: true })}\n` : 'dry-run: ok（沒有寫入、沒有送出任何東西）\n');
    return 0;
  }
  if (r.status === 'ok' && !root) {
    // The card is in the unbound scope. Every panel of the project lists it (src/status/decision-input.js reads all scope files), so this is
    // information, not a loss: say once on stderr where it went (stdout stays the bare id).
    process.stderr.write(`open-decision: note: card ${r.id} written to the UNBOUND scope (${sess.why || 'no root'}); scope_key=${r.scope_key} file=${r.file}; every panel of this project lists unbound cards too, and --root-run-id <id> would bind it to one session root\n`);
  }
  if (r.status === 'ok') {
    const waiting_failed = [];
    for (const id of args['waiting-task']) {
      const progress = spawnSync(fleetBin(), ['task', 'progress', id, 'waiting', '--waiting-on', `card:${r.id}`], { encoding: 'utf8' });
      const reason = progress.error ? progress.error.message : (progress.stderr || '').trim() || `exit code ${progress.status}`;
      // Only the assignee can set waiting_on. When the courier says we are not it, leave a comment so the assignee's lane sets it itself.
      let tail = progress.status === 0 ? 'ok' : reason;
      let commented = false;
      if (progress.status !== 0 && /not_assignee/.test(`${progress.stderr || ''}${progress.stdout || ''}`)) {
        const comment = spawnSync(fleetBin(), ['task', 'comment', id, `卡 ${r.id} 已開，請設 waiting_on card:${r.id}`], { encoding: 'utf8' });
        commented = comment.status === 0;
        tail = `${reason}; comment ${commented ? 'left for the assignee' : `failed: ${(comment.stderr || '').trim() || `exit code ${comment.status}`}`}`;
      }
      if (progress.status === 0) {
        process.stderr.write(`open-decision: waiting task ${id}: ${tail}\n`);
      } else {
        // The card is already open; a failed wait must never look like full success.
        waiting_failed.push(id);
        process.stderr.write(`等待單沒掛上：${id}（${reason}）。${commented ? '已留言請負責席掛：' : ''}卡 ${r.id} 已經開好，不要重開；請 ${id} 的負責席自己掛 card:${r.id}。\n`);
      }
    }
    if (args.kind === 'step' && !(typeof ex.verify === 'string' && ex.verify.trim()) && !(typeof ex.verification === 'string' && ex.verification.trim())) {
      process.stderr.write(`open-decision: warning: --kind step 沒有給驗證方式（--verify <指令或說明> 或 --verification <說明>）；done 時將要求 --evidence <路徑或命令輸出摘要>\n`);
    }
    notifyPm('open', { card_id: r.id, question: args.question, state: 'open', ...(ex.title !== undefined ? { title: ex.title } : {}) });
    process.stdout.write(args.json ? `${JSON.stringify({ ok: true, id: r.id, file: r.file, scope_key: r.scope_key, waiting_failed })}\n` : `${r.id}\n`);
    if (routed && routed.allow) process.stderr.write(`open-decision: 把卡片編號 ${r.id} 送給 PM。\n`);
    // A card written is not a card seen: make sure a watcher publishes it. The card stays written and its id printed either way.
    const vis = require('../src/status/card-visibility').ensureCardVisible({ cwd: path.resolve(args.cwd || process.cwd()), sessionId: sess.session || '', env: process.env });
    if (!vis.ok) {
      process.stderr.write(`open-decision: ERROR: card ${r.id} was written but will NOT appear in any live panel: ${vis.reason}; please ${vis.action}\n`);
      return 5;
    }
    return waiting_failed.length ? 18 : 0;
  }
  process.stderr.write(`open-decision: ${r.message}\n`);
  return 4;
}

function boundaryIdOf(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  const at = value.indexOf(':');
  return (at < 0 ? value : value.slice(0, at)).trim().toLowerCase();
}

// --irreversible is a bare alias of --not-authorized irreversible. Both may be given; one field is stored.
// A different boundary next to the alias is usage (the caller must not get a silent second value).
function applyIrreversibleAlias(args, extra) {
  if (!extra || !extra.irreversible) return null;
  const current = typeof args['not-authorized'] === 'string' ? args['not-authorized'].trim() : '';
  if (!current) { args['not-authorized'] = 'irreversible'; return null; }
  if (boundaryIdOf(current) !== 'irreversible') return '`--irreversible` is `--not-authorized irreversible`; it conflicts with --not-authorized ' + current;
  return null;
}

// operator step/look items without a DOA boundary are out of scope of card routing; PM ruling 2026-11-12
function roleGate({ not_authorized, kind } = {}) {
  if (!text(not_authorized)) return null; // omitted --not-authorized is not a lane refusal
  let role = 'solo';
  try { role = require('./lib/team.js').resolve().role; } catch { role = 'lane'; }
  if (role === 'solo' || role === 'pm') return null;
  if (boundaryIdOf(not_authorized) === 'irreversible') return { allow: true, role };
  return { code: 4, role, message: `refused: a ${role} session does not open an owner card; send the question with scripts/request-decision.js; nothing written` };
}

// Library entry (also used by hooks/ask-decision.js — mods P1W HOOKQ): append one entry to the scope file through the same
// lock + atomic-rename path as `open`; another entry is never touched. `origin` (e.g. "ask_user_question") marks which hook
// opened it; the CLI never sets it. `options` = [{label, description}] (>= 2) or null.
// `not_authorized` goes through the SAME DOA check the CLI `open` runs before writing (BL-0320): in an autonomous
// session a boundary resolve-doa does not mark `escalate` is refused before any write (code 3, "decide it
// yourself"); an unknown boundary id is code 2. The autonomy marker is keyed by `session` when the caller
// passes one (the hooks' payload id), else by the env-keyed session. `doa_role`/`doa_tier` default to the
// CLI's `manager`/`sonnet`.
// Returns { status: 'ok'|'error', id, file, scope_key, message, code? }.
// A card opened from a scratch repo is published to the real hub by the courier's ledger discovery; when the scratch repo is deleted the card
// is an orphan that shows as a real "Needs you" question (2026-11-25: four preview cards). Previews run with a sandbox HOME and AUTOPILOT_CARD_NOTIFY=off.
const SCRATCH_ROOTS = [os.tmpdir(), '/tmp', '/var/tmp', path.join(os.homedir(), '.tmp')];
function scratchCardRefusal(sf) {
  if (process.env.AUTOPILOT_CARD_NOTIFY === 'off' || process.env.AUTOPILOT_ALLOW_SCRATCH_CARD === '1') return null;
  const common = commonDirOf(sf.scope.repo_identity) || '';
  const inScratch = common.includes('/scratchpad/') || SCRATCH_ROOTS.some((r) => r && (common === r || common.startsWith(`${r}${path.sep}`)));
  if (!inScratch) return null;
  return `refused: the repo's git dir ${common} is under a scratch/temp path, so the courier would publish this card to the real hub and leave an orphan when the repo is deleted. Preview with a sandbox HOME and AUTOPILOT_CARD_NOTIFY=off (or AUTOPILOT_ALLOW_SCRATCH_CARD=1 to override).`;
}

function openDecision({ cwd, root, session, question, background, options, recommendation, why, blocks, not_authorized, source, origin, turn_tracked, kind, category, executor, asker, title, from_request, from_request_addr, due_at, attachments, look_target, operator_steps, operator_step_none, verify, repeat_of, repeat_n, not_duplicate_of, not_duplicate_reason, supersede, supersede_reason, reject_duplicates, require_executor, dry_run, doa_role, doa_tier }) {
  // BL-0320: the library path runs the same --not-authorized / DOA check the CLI `open` runs before
  // writing (checkNotAuthorized), so no hook caller can slip a DOA-inside boundary past it. The
  // autonomy marker is keyed by the caller's session when one is passed (the hooks' payload id);
  // otherwise by the env-keyed session, exactly like the CLI shell context.
  const gate = checkNotAuthorized(not_authorized, {
    cwd: path.resolve(cwd || process.cwd()),
    role: text(doa_role) || 'manager',
    tier: text(doa_tier) || 'sonnet',
    autonomous: isAutonomous(typeof session === 'string' && session ? session : undefined),
  });
  if (gate.code === 2) return { status: 'error', code: 2, message: gate.message };
  if (gate.code === 3) return { status: 'error', code: 3, message: gate.message };
  if (gate.warning) process.stderr.write(`open-decision: warning: ${gate.warning}\n`);
  const routed = roleGate({ not_authorized, origin, kind });
  if (routed && routed.code === 4) return { status: 'error', code: 4, message: routed.message };
  if (['identity', 'presence'].includes(category) && !text(operator_step_none)) { // provided steps are still checked; omitted steps are allowed because the question is enough to decide
    const given = (Array.isArray(operator_steps) ? operator_steps : []).map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
    if (given.length) {
      const checked = checkOperatorSteps(given);
      if (!checked.ok) return { status: 'operator_step_refused', reasons: checked.reasons };
    }
  }
  const sf = scopeFile(cwd, root);
  if (!sf) return { status: 'error', message: 'not inside a git repository' };
  const scratch = scratchCardRefusal(sf);
  if (scratch) return { status: 'error', code: 4, message: scratch };
  const entry = {
    id: `d-${crypto.randomBytes(4).toString('hex')}`,
    question,
    background: text(background),
    options: Array.isArray(options) && options.length >= 2
      ? options.map((o) => ({ label: String(o.label), description: text(o.description) || '' })) : null,
    recommendation: text(recommendation), why: text(why), blocks: text(blocks), not_authorized: text(not_authorized), source: text(source),
    opened_at: new Date().toISOString(), opened_by_session: session || null, status: 'open',
  };
  if (text(executor)) entry.executor = executor.trim(); // who executes the answer / who asked: close --answer puts them in the dispatch JSON (BL cardtrail)
  if (text(asker)) entry.asker = asker.trim();
  if (text(from_request)) entry.from_request = from_request.trim();
  if (text(from_request_addr)) entry.from_request_addr = from_request_addr.trim();
  if (Array.isArray(operator_steps)) {
    const steps = operator_steps.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
    if (steps.length) entry.operator_steps = steps;
  }
  if (text(operator_step_none)) entry.operator_step_none = operator_step_none.trim();
  if (typeof title === 'string' && title !== '') entry.title = title; // additive: absent = the readers derive one (cardTitle in src/status/decision-input.js)
  if (typeof repeat_of === 'string' && SAFE_ID.test(repeat_of) && Number.isInteger(repeat_n) && repeat_n >= 2) { entry.repeat_of = repeat_of; entry.repeat_n = repeat_n; }
  if (Array.isArray(not_duplicate_of) && not_duplicate_of.length) entry.not_duplicate_of = [...new Set(not_duplicate_of)];
  if (typeof not_duplicate_reason === 'string' && not_duplicate_reason.trim()) entry.not_duplicate_reason = not_duplicate_reason.trim();
  if (typeof supersede === 'string' && SAFE_ID.test(supersede) && typeof supersede_reason === 'string' && supersede_reason.trim()) {
    entry.supersedes = supersede;
    entry.supersede_reason = supersede_reason.trim();
  }
  if (KINDS.includes(kind)) entry.kind = kind; // additive: absent = unspecified
  if (CATEGORIES.includes(category)) entry.category = category; // additive: set by the CLI `open` (required there); cards from before 2026-11-15 and hook-opened cards have none
  if (typeof due_at === 'string' && Number.isFinite(Date.parse(due_at))) entry.due_at = new Date(Date.parse(due_at)).toISOString(); // additive: absent = no date (dueState 'none')
  if (Array.isArray(attachments)) {
    const clean = attachments.map((a) => (typeof a === 'string' ? a.trim() : '')).filter((a) => a && !/[\x00-\x1f\x7f]/.test(a));
    if (clean.length > 0) entry.attachments = clean;
  }
  if (look_target && typeof look_target === 'object' && !Array.isArray(look_target)) entry.look_target = look_target;
  if (kind === 'step' && typeof verify === 'string' && verify.trim()) {
    if (executableStepVerify(verify.trim(), cwd || process.cwd())) entry.verify = verify.trim();
    else { entry.verify_text = verify.trim(); process.stderr.write('open-decision: --verify 不是可執行指令，已當說明文字保存\n'); }
  }
  if (origin) entry.origin = origin;
  if (turn_tracked === true) entry.turn_tracked = true; // the asker's turn file existed at open time (hooks/ask-decision.js): only then is its absence later evidence the session ended
  // Shared by the dry-run path and the locked path so the two cannot drift. Reads cards; writes nothing.
  const prewriteChecks = () => {
    if (reject_duplicates === true) {
      const allCards = allProjectCards(cwd);
      const answeredHit = findAnsweredDuplicate(allCards, entry);
      if (answeredHit) {
        const canSupersede = typeof supersede === 'string' && supersede === answeredHit.id && typeof supersede_reason === 'string' && supersede_reason.trim();
        if (!canSupersede) {
          return {
            status: 'answered_duplicate',
            answered: {
              id: answeredHit.id,
              status: cardState(answeredHit),
              answer: answeredHit.answer !== undefined ? answeredHit.answer : null,
              closed_at: answeredHit.closed_at || null,
            },
          };
        }
      }
      const acknowledged = new Set(Array.isArray(not_duplicate_of) ? not_duplicate_of : []);
      if (answeredHit) acknowledged.add(answeredHit.id);
      const duplicate = findDuplicateCards(allCards.filter((e) => !isClosedEntry(e)), entry).find((match) => !acknowledged.has(match.id));
      if (duplicate) return { status: 'duplicate', duplicate };
    }
    const executorRequired = category === 'presence' || kind === 'step' || !['step', 'look'].includes(kind);
    if (require_executor === true && executorRequired && !text(executor)) {
      const specific = category === 'presence' || kind === 'step';
      return { status: 'missing_executor', specific };
    }
    return null;
  };
  if (dry_run) {
    try { return prewriteChecks() || { status: 'ok', dry_run: true }; } catch (error) { return { status: 'error', message: error.message }; }
  }
  try {
    fs.mkdirSync(sf.dir, { recursive: true, mode: 0o700 });
    return withWriteLock({ storeDir: sf.dir, lockFile: path.join(sf.dir, `${sf.scope.project_key}.open.lock`), name: `${sf.scope.project_key}.open`, timeoutMs: 5000 }, () => {
      const blocked = prewriteChecks();
      if (blocked) return blocked;
      return withWriteLock({ storeDir: sf.dir, lockFile: `${sf.file}.lock`, name: path.basename(sf.file), timeoutMs: 5000 }, () => {
        // The target file may be damaged: preserve its bytes first (rename, never overwrite) so the new card
        // does not silently destroy the cards still in it. A rename failure throws -> open fails, nothing written.
        preserveDamagedFile(sf.file, { schema: SCHEMA, projectKey: sf.scope.project_key, identity: sf.scope.repo_identity });
        writeEntries(sf, root, [...readFile(sf.file, { all: true }), entry]);
        mirrorCard(cwd || process.cwd(), entry);
        return { status: 'ok', id: entry.id, file: sf.file, scope_key: sf.key };
      });
    });
  } catch (error) {
    return { status: 'error', message: error.message };
  }
}

// ---- due-sweep (PM 01M78866 item c; header "Dated cards") ----
// The cards of one project (every scope file in `dir`, bound by readScopeFile, one record per id via pickCards) that are live and due at nowMs
// and have not fired for their current due_at. Each is recorded in <dir>/<projectKey>.due-sweep.state under a lock, so it fires once.
// -> [{ id, title, due_at }] (oldest due_at first). Nothing due -> [] and nothing is written (no dir, no lock file). Throws on a lock/write failure.
// Shared by the `due-sweep` CLI and the runs watcher's tick (src/status/runs-watch.js); Node built-ins only.
const DUE_SWEEP_SCHEMA = 'autopilot.due-sweep/1';
const dueSweepFile = (dir, projectKey) => path.join(dir, `${projectKey}.due-sweep.state`); // not *.json: never mistaken for a scope file
function dueSweep({ dir, projectKey, identity, nowMs = Date.now(), damaged } = {}) {
  if (!dir || !projectKey) return [];
  const items = [];
  for (const file of listScopeFiles(dir, projectKey)) {
    const scanned = scanScopeFile(file, { schema: SCHEMA, projectKey, identity });
    if (scanned && scanned.damaged) { if (Array.isArray(damaged)) damaged.push(scanned); continue; }
    if (scanned && scanned.ok) for (const e of scanned.value.decisions) if (validEntry(e)) items.push({ file, e });
  }
  const live = pickCards(items).map((w) => w.e).filter((e) => !isClosedEntry(e));
  const due = live.filter((e) => dueState(e, nowMs) === 'due')
    .sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at) || (a.id < b.id ? -1 : 1));
  if (due.length === 0) return [];
  const stateFile = dueSweepFile(dir, projectKey);
  const { cardTitle } = require('../src/status/decision-input');
  return withWriteLock({ storeDir: dir, lockFile: `${stateFile}.lock`, name: path.basename(stateFile), timeoutMs: 3000 }, () => {
    let fired = {};
    try {
      const v = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (v && v.schema === DUE_SWEEP_SCHEMA && v.fired && typeof v.fired === 'object' && !Array.isArray(v.fired)) fired = v.fired;
    } catch (_error) { /* no state yet (or unreadable): nothing has fired */ }
    const liveIds = new Set(live.map((e) => e.id));
    const next = {};
    for (const [id, at] of Object.entries(fired)) if (liveIds.has(id)) next[id] = at; // a closed / vanished card is forgotten
    const out = [];
    for (const e of due) {
      const at = new Date(Date.parse(e.due_at)).toISOString();
      if (next[e.id] === at) continue; // already fired for this due_at
      next[e.id] = at;
      out.push({ id: e.id, title: String(cardTitle(e)).replace(/[\r\n\t]+/g, ' '), due_at: at });
    }
    const changed = out.length > 0 || Object.keys(next).length !== Object.keys(fired).length;
    if (changed) {
      const tmp = `${stateFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ schema: DUE_SWEEP_SCHEMA, project_key: projectKey, last_sweep_at: new Date(nowMs).toISOString(), fired: next }, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
    }
    return out;
  });
}

// Apply `patch` to the entry `id` of the scope `file` under the same lock. Only an OPEN question matches (`any: true`: a card in any state);
// `isOurs(entry)` (optional) must agree first. The entry STAYS in the file: closing keeps the record (status closed, closed_at, answer).
// Returns { status: 'updated'|'absent'|'error', entry, message }; never throws. Idempotent: an answered card (any state but open) is 'absent'.
function patchDecision(file, id, patch, { isOurs, any } = {}) {
  // Nothing to change: do not enter the lock, whose store dir / lock file would create decisions/ in a repo that never opened one.
  if (!fs.existsSync(file)) return { status: 'absent' };
  try {
    return withWriteLock({ storeDir: path.dirname(file), lockFile: `${file}.lock`, name: path.basename(file), timeoutMs: 3000 }, () => {
      const entries = readFile(file, { all: true });
      const hit = entries.find((e) => e.id === id && (any || isOpenEntry(e)));
      if (!hit || (isOurs && !isOurs(hit))) return { status: 'absent' };
      const delta = typeof patch === 'function' ? patch(hit) : patch; // a function patch sees the stored entry under the lock (appending to an array field)
      if (delta && delta.__no_write === true) return { status: 'matched', entry: hit };
      const next = { ...hit, ...delta };
      if (!isOpenEntry(next)) delete next.reask_at;
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      writeEntries({ file, scope: { repo_identity: v.repo_identity, project_key: v.project_key } }, v.root_run_id, entries.map((e) => (e === hit ? next : e)));
      const common = commonDirOf(v.repo_identity);
      if (common) {
        const cwd = path.dirname(common);
        mirrorCard(cwd, next);
        const sent = (Array.isArray(next.answers) ? next.answers : []).filter((a) => a.sent_message_id && !(Array.isArray(hit.answers) ? hit.answers : []).some((old) => old.answer_id === a.answer_id && old.sent_message_id));
        for (const answer of sent) mirrorRuling(cwd, next, answer);
        if (!next.answer_id && next.answer && !hit.answer && !isOpenEntry(next)) mirrorRuling(cwd, next, next);
      }
      return { status: 'updated', entry: next };
    });
  } catch (error) {
    return error && error.code === 'ENOENT' ? { status: 'absent' } : { status: 'error', message: error.message };
  }
}

// Record a correction of an answer on the entry `id` (any state: the card is normally closed already). Appends to `answer_corrections`; status, closed_at and answer are NOT touched,
// so a correction can neither close nor reopen a card. -> { status: 'updated'|'absent'|'error' }.
function recordCorrection(file, id, correction) {
  return patchDecision(file, id, (hit) => ({ answer_corrections: [...(Array.isArray(hit.answer_corrections) ? hit.answer_corrections : []), correction] }), { any: true });
}

// Close the entry `id` of the scope `file`. A card without a nonblank answer can only be closed by an explicit withdrawal.
// Returns { status: 'closed'|'absent'|'error', message }; never throws.
function closeDecisionById(file, id, isOurs, answerOrWithdrawal) {
  const answer = typeof answerOrWithdrawal === 'string' ? answerOrWithdrawal.trim() : '';
  const withdrawal = answerOrWithdrawal && typeof answerOrWithdrawal === 'object' ? answerOrWithdrawal : null;
  if (isOurs || !fs.existsSync(file)) {
    const probe = patchDecision(file, id, () => ({ __no_write: true }), { isOurs, any: true });
    if (probe.status === 'absent' || probe.status === 'error') return probe;
  }
  if (!answer && !(withdrawal && withdrawal.withdrawn === true && typeof withdrawal.reason === 'string' && withdrawal.reason.trim() && typeof withdrawal.by === 'string' && withdrawal.by.trim())) {
    return { status: 'error', message: 'closing without an answer requires an explicit withdrawal with reason and actor' };
  }
  const patch = { status: 'closed', closed_at: new Date().toISOString(), answer: answer || null, reask_at: undefined };
  if (!answer) {
    const by = withdrawal.by.trim();
    const seat = seatAddressForWithdraw();
    Object.assign(patch, { closed_via: 'withdrawn', withdraw_reason: withdrawal.reason.trim(), withdrawn_by: seat || by, ...(seat ? { withdrawn_actor: by } : {}) });
  }
  const r = patchDecision(file, id, patch, { isOurs });
  return r.status === 'updated' ? { status: 'closed' } : r;
}

// A decline stays open. last_answer is the text; reask_at is when to ask again. `answer` is not set, nothing is sent, the PM is not told.
// Only an open card matches, so a second decline on the same card moves reask_at. -> { status: 'reask', reask_at, entry, executor } | patchDecision's absent/error.
function recordDecline(file, id, answerText, reaskMs) {
  const at = reaskAt(reaskMs);
  const r = patchDecision(file, id, { status: 'open', last_answer: answerText, reask_at: at });
  if (r.status === 'updated') return { status: 'reask', reask_at: r.entry.reask_at, entry: r.entry, executor: r.entry.executor };
  return r;
}

// The answer text of one `[待決回覆]` line. A 3- or 4-field pane line is read with decide-line (excerpt of the stored question).
// A 2-field test/legacy line falls back to the text after the last ` → `, cut at `｜`. null = no answer text on the line.
function panelAnswerText(line, question) {
  if (typeof line !== 'string' || line === '') return null;
  const dl = require('./lib/decide-line');
  const parsed = dl.parseDecideLine(line);
  if (parsed && typeof question === 'string' && question.trim()) {
    const prefix = `${dl.wire(dl.excerptOf(question))} → `;
    if (parsed.body.startsWith(prefix)) {
      const answer = parsed.body.slice(prefix.length).trim();
      if (parsed.note && parsed.note.startsWith('補充：') && answer === '都不選') {
        const note = parsed.note.slice('補充：'.length).trim();
        return note || null;
      }
      return answer || null;
    }
  }
  const arrow = ' → ';
  const at = line.lastIndexOf(arrow);
  if (at < 0) return null;
  let rest = line.slice(at + arrow.length);
  const bar = rest.indexOf('｜');
  if (bar >= 0) rest = rest.slice(0, bar);
  rest = rest.trim();
  return rest || null;
}

// The panel answer. Decline stays open. operator_steps and a non-decline go to awaiting_operator_action.
// A nonempty answer without operator steps closes with that answer; missing text leaves the card open.
// -> { status: 'closed'|'reask'|'awaiting'|'absent'|'error', reask_at?, message? }
function closePanelAnswer(file, id, line) {
  const hit = readFile(file, { all: true }).find((e) => e.id === id);
  if (!hit) {
    const probe = patchDecision(file, id, () => ({ __no_write: true }), { any: true });
    if (probe.status === 'error') return probe;
    return { status: 'absent' };
  }
  if (!isOpenEntry(hit)) return { status: 'error', message: `no open card ${id}` };
  const answerText = panelAnswerText(line, hit.question);
  if (answerText === null || !answerText.trim()) {
    const probe = patchDecision(file, id, () => ({ __no_write: true }), { any: true });
    if (probe.status === 'error') return probe;
    return { status: 'error', message: `card ${id} has no answer text; left open` };
  }
  if (answerText !== null && isDeclineAnswer(answerText)) {
    const d = recordDecline(file, id, answerText, REASK_DEFAULT_MS);
    return d.status === 'reask' ? { status: 'reask', reask_at: d.reask_at } : d;
  }
  const awaitingText = answerText !== null ? awaitingTextFor(hit, null) : null;
  if (awaitingText) {
    const r = patchDecision(file, id, {
      status: 'awaiting_operator_action', answered_at: new Date().toISOString(), answer: answerText, awaiting_operator: awaitingText, reask_at: undefined,
    });
    return r.status === 'updated' ? { status: 'awaiting' } : r;
  }
  const r = patchDecision(file, id, { status: 'closed', closed_at: new Date().toISOString(), answer: answerText.trim(), reask_at: undefined });
  return r.status === 'updated' ? { status: 'closed' } : r;
}

// The dispatch a caller must send for `close --answer` with an executor (PM ruling 01M6RV0Y02 — overridden for panel answers by PM 01M6ZXJYTQ, 2026-11-09, see deliverAnswer: this `close --answer` packet is still not sent by this script). Plain data, printed as one JSON.
function dispatchPacket({ id, question, answer, executor, asker, awaiting, status, at }) {
  const head = `[卡片答覆 ${id}] ${question}\n答覆原文：\n${answer}\n`;
  const task = `${head}${awaiting ? `此答覆還需操作員本人動手：${awaiting}（卡片狀態 awaiting_operator_action，操作員做完會用 done 結束）\n` : ''}請依上面的答覆執行，完成後回報卡號 ${id}。`;
  const out = { ok: true, id, status, answer };
  if (status === 'pending_dispatch') out.pending_dispatch_at = at;
  out.dispatch = { to: executor, task };
  out.fyi = asker ? { to: asker, text: `fyi ${head}已交給 ${executor} 執行。${awaiting ? `還需操作員本人動手：${awaiting}。` : ''}` } : null;
  out.then = status === 'pending_dispatch'
    ? `送出 dispatch（和 fyi）之後執行：node scripts/open-decision.js close --id ${id} --dispatched <task_id>`
    : `操作員做完後執行：node scripts/open-decision.js done --id ${id}`;
  return out;
}

// ---- Panel answer delivery (PM 01M6ZXJYTQ, 2026-11-09; overrides PM ruling 01M6RV0Y02 for panel answers). Header: "Panel answer delivery". ----
// The sender is ONE function so a later session-signed dispatch can replace it. It must stay the shell `fleet send` (session-signed inside Claude Code);
// `fleet dispatch` signs as <ns>/<courier>/fleet-cli and FLEET_AS_CLI forces that identity, so both are kept out.
const SEND_TIMEOUT_MS = 20000;
const CLAIM_MARGIN_MS = 10000; // a claim younger than SEND_TIMEOUT_MS + this is live
const CLAIM_PID_CAP_MS = 300000; // an older claim still counts while its pid lives, but never longer than this (pid reuse)
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// A claim ({pid, at}) written under the decision-file lock before a send: another caller that sees a live one does not send.
function claimLive(cl, now) {
  if (!cl || typeof cl !== 'object') return false;
  const age = now - Date.parse(cl.at);
  if (!Number.isFinite(age)) return false;
  return age < SEND_TIMEOUT_MS + CLAIM_MARGIN_MS || (Number.isInteger(cl.pid) && pidAlive(cl.pid) && age < CLAIM_PID_CAP_MS);
}

// `fleet send` stdout is a JSON ack line ({"ok":true,"message_id":...}), but the CLI may print a human line
// (「已送出 <id>」) before it. Try every line (and the whole block, when it spans lines) as JSON and keep the
// objects that parse; the caller picks the ack.
function sendAcks(stdout) {
  const raw = String(stdout || '');
  const out = [];
  const tryParse = (s) => {
    const t = s.trim();
    if (!t) return;
    try {
      const j = JSON.parse(t);
      if (j && typeof j === 'object') out.push(j);
    } catch (_e) { /* not JSON: tolerated (human line) */ }
  };
  for (const line of raw.split(/\r?\n/)) tryParse(line);
  if (raw.includes('\n')) tryParse(raw); // whole block: multi-line JSON (a single line was already parsed by the loop)
  return out;
}

function parseSent(stdout) {
  for (const j of sendAcks(stdout)) {
    if (j.ok === true && typeof j.message_id === 'string' && j.message_id) return { ok: true, message_id: j.message_id };
  }
  return null;
}

function fleetBin() {
  return process.env.FLEET_BIN || process.env.AUTOPILOT_FLEET_BIN || require('./lib/fleet-task.js').bin(process.env);
}

function fleetWhoami(timeoutMs = 5000) {
  const r = spawnSync(fleetBin(), ['whoami'], { encoding: 'utf8', timeout: timeoutMs, env: process.env });
  if (r.error || r.status !== 0) return null;
  const raw = String(r.stdout || '').trim();
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    const addr = j && (j.address || j.addr || j.identity || j.me);
    if (typeof addr === 'string' && addr.trim()) return addr.trim();
  } catch (_e) { /* plain text */ }
  const first = raw.split(/\r?\n/)[0].trim();
  return first || null;
}

function sendFleet(to, text, timeoutMs = SEND_TIMEOUT_MS) {
  const env = { ...process.env };
  delete env.FLEET_AS_CLI;
  delete env.FLEET_FYI; // the executor must act on this: not an FYI
  const r = spawnSync(fleetBin(), ['send', to, text], { encoding: 'utf8', timeout: timeoutMs, env });
  if (r.error) {
    // a timeout can come after the hub committed the send: a message id already on stdout means it went out (a resend would duplicate it)
    const sent = parseSent(r.stdout);
    if (sent) return sent;
    return { ok: false, error: r.error.code === 'ENOENT' ? 'no fleet binary' : r.error.message };
  }
  if (r.status !== 0) return { ok: false, error: `fleet send exit ${r.status}: ${String(r.stderr || '').trim().split('\n')[0] || 'no output'}` };
  const acks = sendAcks(r.stdout);
  if (acks.length === 0) return { ok: false, error: 'fleet send exit 0 but stdout is not JSON' };
  const sent = parseSent(r.stdout);
  if (!sent) return { ok: false, error: 'fleet send exit 0 but the output has no ok:true + message_id' };
  return sent;
}

const nonEmpty = (x) => (typeof x === 'string' && x !== '' ? x : null);
// Local fallback when verify stdout has no answer_digest. Binds the card: sha256 of the fixed-key
// JSON {answer_id, card_id, free_text, option} (keys in that order). Absent text is null.
// cardId and answerId are arguments; nothing else is read.
const answerDigest = (cardId, answerId, freeText, option) => crypto.createHash('sha256').update(JSON.stringify({
  answer_id: answerId,
  card_id: cardId,
  free_text: nonEmpty(freeText),
  option: nonEmpty(option),
})).digest('hex');

// A hex run of 32 or more chars is cut to its first 16: fleet refuses such a body as a secret (long_hex_run).
// The one shared copy lives in lib/fleet-task.js (which applies it to every fleet-bound text); no local second copy.
const shortHex = require('./lib/fleet-task').shortHex;

// The delivery text (answer_digest is cut to 16 chars: fleet refuses a body with a long hex run as a secret, and the full digest stays on the card): one field per line, the receiver's rule "Operator answers on PM cards" trusts it by the attested `from`. Values are verbatim (a multi-line value continues on the next lines).
function deliveryText(c) {
  const opt = Array.isArray(c.options) ? c.options.find((o) => o.label === c.answer_option) : null;
  const optionLine = c.answer_option === null || c.answer_option === undefined ? '(none)' : (opt && opt.description ? `${c.answer_option} — ${opt.description}` : c.answer_option);
  const lines = [`[操作員答覆] ${c.id}`, `answer_id: ${c.answer_id}`, `executor: ${c.executor}`, `question: ${c.question}`, `option: ${optionLine}`,
    `free_text: ${nonEmpty(c.answer_free_text) === null ? '(none)' : c.answer_free_text}`, `answer_digest: ${shortHex(c.answer_digest)}`];
  if (c.free_text_source === 'local' && nonEmpty(c.answer_free_text) !== null) lines.push('free_text_source: local (the owner\'s note, relayed from the panel line; the courier did not store it, so answer_digest does not cover it)');
  if (nonEmpty(c.request_id)) lines.push(`request_id: ${c.request_id}`);
  return lines.join('\n');
}

// Two kinds of delivery failure (PM 01M85R084V ruling A): 'env' = nothing reached the peer (no fleet binary, hub/courier unreachable, timeout,
// hook budget spent): retry later, fix the host. 'rejected' = the peer or hub answered and refused (fleet send non-zero exit, or no message_id in the output): resending the same text will not help.
const FAILURE_ENV = /no fleet binary|ENOENT|ETIMEDOUT|timed? ?out|ECONNREFUSED|ECONNRESET|EAI_AGAIN|unreachable|hub (is )?(down|not reachable)|courier (is )?(down|not running|not reachable)|hook_budget/i;
const failureKind = (error) => (FAILURE_ENV.test(String(error || '')) ? 'env' : 'rejected');
const FAILURE_KIND_LABEL = { env: '環境類', rejected: '對方拒收類' };

const receiptLine = (r) => (r.status === 'in_flight'
  ? `[答覆送出中] ${r.id} → ${r.executor}: 另一個程序正在送出，這次未重送`
  : r.status === 'sent' || r.status === 'already'
  ? `[答覆已送達] ${r.id} → ${r.executor} message_id=${r.message_id}${r.status === 'already' ? '（先前已送，未重送）' : ''}`
  : `[答覆未送達] ${r.id} → ${r.executor}: [${FAILURE_KIND_LABEL[failureKind(r.error)]}] ${r.error}（第 ${r.attempts} 次；卡片留在 pending_dispatch；重送：node scripts/open-decision.js redeliver --id ${r.id}）`);

// ---- Card answers (append-only). card.answers = [{ answer_id, answer, answer_option, answer_free_text, answer_digest, sent_message_id|null, sent_at|null }].
// An entry is never edited except to stamp its own sent_message_id/sent_at, and never removed. The top-level answer / answer_id / ... fields mirror the LATEST entry for readers
// (the panel, patrol); sending reads answers[] only. A card from before this shape (single answer fields, next_answer, sent_answers, dispatched_message_id) is read as answers[] here.
function answersOf(h) {
  if (Array.isArray(h.answers)) return h.answers;
  const sentBefore = new Map((Array.isArray(h.sent_answers) ? h.sent_answers : []).map((s) => [s.answer_id, s]));
  const out = [];
  const add = (f, sentId, sentAt) => { if (!out.some((x) => x.answer_id === f.answer_id)) out.push({ answer_id: f.answer_id, answer: f.answer, answer_option: f.answer_option, answer_free_text: f.answer_free_text, ...(f.free_text_source ? { free_text_source: f.free_text_source } : {}), answer_digest: f.answer_digest, sent_message_id: sentId || null, sent_at: sentAt || null }); };
  for (const s of sentBefore.values()) add({ answer_id: s.answer_id }, s.message_id, s.at);
  if (h.answer_id || h.dispatched_message_id) {
    const s = sentBefore.get(h.answer_id);
    add({ answer_id: h.answer_id || null, answer: h.answer, answer_option: h.answer_option, answer_free_text: h.answer_free_text, free_text_source: h.free_text_source, answer_digest: h.answer_digest }, h.dispatched_message_id || (s && s.message_id), h.dispatched_at || (s && s.at));
  }
  if (h.next_answer && h.next_answer.answer_id) add(h.next_answer);
  return out;
}
// The patch that stores `a` as the card's answers[] (and drops the pre-array fields). Applied by every writer, so a card is migrated by its first write.
const withAnswers = (a) => ({ answers: a, next_answer: undefined, sent_answers: undefined });
const lastSent = (a) => [...a].reverse().find((x) => x.sent_message_id) || null;

const MIN_SEND_WINDOW_MS = 5000; // less time than this left on the caller's deadline: no send is started
const REDELIVER_BUDGET_MS = 90000; // `redeliver` gives each card this long from its start

// Send every unsent answer of a parked card, oldest first, one message each, under one claim held across the whole loop (dispatch_claim {pid, at}, taken under the decision-file lock).
// Another pid's live claim -> in_flight (the holder's loop sends whatever is appended meanwhile). The card leaves pending_dispatch only in the locked write that finds no unsent answer; that same
// write drops the claim, so an answer appended meanwhile is either seen by that check or arrives after the release and its own sendParked sends it.
// That write closes the card, unless it has operator_steps and the stored answer is not a decline: then it is awaiting_operator_action (delivery ids kept, no closed_at). A decline stays open with reask_at.
// `deadline` is an absolute ms epoch. -> { status: 'sent'|'failed'|'deferred'|'already'|'in_flight'|'not_parked'|'absent'|'error', id, executor, message_id?, error?, attempts? }
function sendParked(file, id, sender = sendFleet, { deadline = Date.now() + SEND_TIMEOUT_MS } = {}) {
  let seen = null;
  let won = false;
  const cl = patchDecision(file, id, (h) => {
    seen = h;
    const a = answersOf(h);
    if (!isPendingDispatchEntry(h) || !h.executor || a.length === 0) return {};
    const k = h.dispatch_claim;
    if (claimLive(k, Date.now()) && k.pid !== process.pid) return {};
    won = true;
    return { ...withAnswers(a), dispatch_claim: { pid: process.pid, at: new Date().toISOString() } };
  }, { any: true });
  if (cl.status === 'absent') return { status: 'absent', id };
  if (cl.status === 'error') return { status: 'error', id, error: cl.message };
  if (!won) {
    if (!isPendingDispatchEntry(seen)) return seen.dispatched_message_id && isClosedEntry(seen) ? { status: 'already', id, executor: seen.executor, message_id: seen.dispatched_message_id } : { status: 'not_parked', id };
    if (!seen.executor || answersOf(seen).length === 0) return { status: 'not_parked', id };
    return { status: 'in_flight', id, executor: seen.executor };
  }
  let last = null;
  for (;;) {
    let next = null;
    let card = null;
    let allSent = false;
    const pick = patchDecision(file, id, (h) => {
      const a = answersOf(h);
      next = a.find((x) => !x.sent_message_id) || null;
      card = h;
      if (next) return {};
      allSent = true;
      const l = lastSent(a);
      const answerText = typeof h.answer === 'string' ? h.answer : (l && typeof l.answer === 'string' ? l.answer : '');
      const delivered = { dispatched_message_id: l.sent_message_id, dispatched_via: 'send', dispatched_at: l.sent_at || undefined, dispatch_error: undefined, dispatch_claim: undefined };
      // A decline is not parked on an open card. This only fires when every stored answer is a decline, so a later decline cannot reopen a card that already delivered a real answer.
      const everyDecline = a.length > 0 && a.every((x) => isDeclineAnswer(typeof x.answer === 'string' ? x.answer : ''));
      if (everyDecline) return { status: 'open', last_answer: answerText, reask_at: reaskAt(REASK_DEFAULT_MS), ...delivered };
      const awaitingText = awaitingTextFor(h, null);
      if (awaitingText) return { status: 'awaiting_operator_action', answered_at: new Date().toISOString(), awaiting_operator: awaitingText, reask_at: undefined, ...delivered };
      return { status: 'closed', closed_at: new Date().toISOString(), reask_at: undefined, ...delivered };
    }, { any: true });
    if (pick.status !== 'updated') return { status: 'error', id, executor: seen.executor, error: `could not read or close the card: ${pick.message || pick.status}`, message_id: last ? last.sent_message_id : undefined };
    if (allSent) { const l = last || lastSent(answersOf(card)); return { status: last ? 'sent' : 'already', id, executor: card.executor, message_id: l.sent_message_id }; }
    const remaining = deadline - Date.now();
    if (remaining < MIN_SEND_WINDOW_MS) {
      const d = patchDecision(file, id, (h) => ({ dispatch_error: 'hook_budget', dispatch_attempts: (h.dispatch_attempts || 0) + 1, last_dispatch_attempt_at: new Date().toISOString(), dispatch_claim: undefined }), { any: true });
      return { status: 'deferred', id, executor: card.executor, error: 'hook_budget', attempts: d.entry ? d.entry.dispatch_attempts : undefined };
    }
    const r = sender(card.executor, deliveryText({ ...card, ...next }), Math.min(SEND_TIMEOUT_MS, remaining));
    const now = new Date().toISOString();
    if (!r.ok) {
      const p = patchDecision(file, id, (h) => ({ dispatch_error: r.error, dispatch_attempts: (h.dispatch_attempts || 0) + 1, last_dispatch_attempt_at: now, dispatch_claim: undefined }), { any: true });
      return { status: 'failed', id, executor: card.executor, error: r.error, attempts: p.entry ? p.entry.dispatch_attempts : 1 };
    }
    // The message id is persisted before anything else; the claim is refreshed in the same write. If this write fails the card is not closed and the claim stays.
    const p = patchDecision(file, id, (h) => ({ ...withAnswers(answersOf(h).map((x) => (x.answer_id === next.answer_id ? { ...x, sent_message_id: r.message_id, sent_at: now } : x))), dispatch_claim: { pid: process.pid, at: now } }), { any: true });
    if (p.status !== 'updated') return { status: 'error', id, executor: card.executor, error: `sent (${r.message_id}) but the card could not be marked: ${p.message || p.status}`, message_id: r.message_id };
    last = { sent_message_id: r.message_id };
  }
}

// Append the courier-verified answer `v` ({ answer: {option, free_text, answer_digest?}, answer_id }) to an OPEN or pending_dispatch executor card and park it in pending_dispatch.
// answer_digest is the courier's non-empty string, verbatim; otherwise the local card-bound digest.
// A replay (answer_id already in answers[], sent or not) changes nothing; an entry is never edited or removed. A closed card that was delivered is 'ok' (sendParked says 'already').
// -> { status: 'ok'|'reask'|'absent'|'not_parked'|'error' }; reask = a decline, card stays open; not_parked = closed/awaiting without a delivery: nothing to deliver.
function parkAnswer(file, id, v) {
  const c = readFile(file, { all: true }).find((e) => e.id === id);
  if (!c) return { status: 'absent', id };
  if (isClosedEntry(c) && c.dispatched_message_id) return { status: 'ok', id, executor: c.executor };
  const a = v.answer;
  const declineText = nonEmpty(a.option) !== null ? nonEmpty(a.option) : nonEmpty(a.free_text);
  // A decline is not appended and not sent. An open card (or a pending card that has no answer yet) stays open with reask_at.
  // A pending card that already has an answer keeps that answer: the decline is not written over it.
  if (isDeclineAnswer(declineText) && (isOpenEntry(c) || (isPendingDispatchEntry(c) && answersOf(c).length === 0))) {
    const d = isOpenEntry(c)
      ? recordDecline(file, id, declineText, REASK_DEFAULT_MS)
      : patchDecision(file, id, { status: 'open', last_answer: declineText, reask_at: reaskAt(REASK_DEFAULT_MS), pending_dispatch_at: undefined, dispatch_error: undefined, dispatch_claim: undefined }, { any: true, isOurs: isPendingDispatchEntry });
    if (d.status === 'reask' || d.status === 'updated') return { status: 'reask', id, executor: c.executor, reask_at: d.reask_at || (d.entry && d.entry.reask_at) };
    if (d.status === 'error') return { status: 'error', id, executor: c.executor, error: d.message };
    return { status: 'not_parked', id, executor: c.executor };
  }
  if (isPendingDispatchEntry(c) && isDeclineAnswer(declineText)) return { status: 'ok', id, executor: c.executor };
  const option = nonEmpty(a.option);
  const courierFt = nonEmpty(a.free_text);
  // an option answer whose note the courier did not keep: the panel line's note (v.local_note), marked local; the courier's own free text always wins
  const localNote = option !== null && courierFt === null ? nonEmpty(v.local_note) : null;
  const ft = courierFt !== null ? courierFt : localNote;
  const now = new Date().toISOString();
  const courierDigest = nonEmpty(a.answer_digest);
  const entry = { answer_id: v.answer_id, answer: option !== null ? option : ft, answer_option: option, answer_free_text: ft, ...(localNote !== null ? { free_text_source: 'local' } : {}), answer_digest: courierDigest !== null ? courierDigest : answerDigest(id, v.answer_id, a.free_text, a.option), sent_message_id: null, sent_at: null };
  const p = patchDecision(file, id, (h) => {
    const cur = answersOf(h);
    if (cur.some((x) => x.answer_id === v.answer_id)) return { ...withAnswers(cur), ...(isOpenEntry(h) ? {} : { reask_at: undefined }) };
    const { sent_message_id: _s, sent_at: _t, ...fields } = entry;
    return { ...withAnswers([...cur, entry]), status: 'pending_dispatch', pending_dispatch_at: isPendingDispatchEntry(h) && h.pending_dispatch_at ? h.pending_dispatch_at : now, ...fields, dispatch_error: undefined, reask_at: undefined };
  }, { any: true, isOurs: (h) => isOpenEntry(h) || isPendingDispatchEntry(h) });
  if (p.status === 'error') return { status: 'error', id, executor: c.executor, error: p.message };
  if (p.status === 'absent') return { status: 'not_parked', id, executor: c.executor };
  return { status: 'ok', id, executor: c.executor };
}

function forwardMessageText(card) {
  const qLine = String(card.question || '').replace(/[\r\n]+/g, ' ').trim();
  return [
    `[決策卡答覆轉送] ${card.id}`,
    `from_request: ${card.from_request}`,
    `question: ${qLine}`,
    `answer: ${card.answer !== undefined && card.answer !== null ? card.answer : ''}`,
  ].join('\n');
}

function forwardToRequester(file, id, sender = sendFleet, { retry = false } = {}) {
  const card = readFile(file, { all: true }).find((e) => e.id === id);
  if (!card) return { status: 'absent', id };
  if (!card.from_request) {
    if (card.forward_status !== 'skipped_no_requester') {
      patchDecision(file, id, { forward_status: 'skipped_no_requester' }, { any: true });
    }
    return { status: 'skipped_no_requester', id };
  }
  if (!retry && card.forward_status === 'sent') {
    return { status: 'already', id, message_id: card.forward_message_id };
  }
  if (!card.from_request_addr) {
    const err = 'no from_request_addr';
    const p = patchDecision(file, id, (h) => ({
      forward_status: 'failed',
      forward_error: err,
      forward_attempts: (h.forward_attempts || 0) + 1,
    }), { any: true });
    return { status: 'failed', id, error: err, attempts: p.entry ? p.entry.forward_attempts : 1 };
  }
  const r = sender(card.from_request_addr, forwardMessageText(card), SEND_TIMEOUT_MS);
  if (r && r.ok && typeof r.message_id === 'string' && r.message_id) {
    patchDecision(file, id, {
      forward_status: 'sent',
      forward_message_id: r.message_id,
      forward_error: undefined,
    }, { any: true });
    return { status: 'sent', id, message_id: r.message_id };
  }
  const err = String((r && r.error) || 'fleet send failed').slice(0, 200);
  const p = patchDecision(file, id, (h) => ({
    forward_status: 'failed',
    forward_error: err,
    forward_attempts: (h.forward_attempts || 0) + 1,
  }), { any: true });
  return { status: 'failed', id, error: err, attempts: p.entry ? p.entry.forward_attempts : 1 };
}

// The CLI/library entry: park the answer, then send it (and any older unsent answer of the card).
function deliverAnswer(file, id, v, sender = sendFleet, opts) {
  const k = parkAnswer(file, id, v);
  if (k.status === 'absent' || k.status === 'error' || k.status === 'reask') return k;
  const res = sendParked(file, id, sender, opts);
  if (res.status === 'sent' || res.status === 'already') {
    forwardToRequester(file, id, sender);
  }
  return res;
}

// An executor card whose answer cannot be delivered (no courier, verify failed, ...) is never closed: it is parked in pending_dispatch with dispatch_error naming the reason.
// -> { status: 'parked'|'no_executor'|'absent', id }. No answer_id is stored, so `redeliver` reports it and skips it.
function parkUndelivered(file, id, reason) {
  const c = readFile(file, { all: true }).find((e) => e.id === id);
  if (!c) return { status: 'absent', id };
  if (!c.executor || !(isOpenEntry(c) || isPendingDispatchEntry(c))) return { status: 'no_executor', id };
  const now = new Date().toISOString();
  const p = patchDecision(file, id, (h) => ({ status: 'pending_dispatch', pending_dispatch_at: h.pending_dispatch_at || now, dispatch_error: reason, dispatch_attempts: (h.dispatch_attempts || 0) + 1, last_dispatch_attempt_at: now, reask_at: undefined }), { any: true, isOurs: (h) => isOpenEntry(h) || isPendingDispatchEntry(h) });
  if (p.status === 'error') return { status: 'error', id, executor: c.executor, error: p.message };
  if (p.status === 'absent') return { status: 'no_executor', id };
  return { status: 'parked', id, executor: c.executor, error: reason, attempts: p.entry.dispatch_attempts };
}

const SAFE_DISPATCH_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

// Refusal for pending_dispatch (plain close, done without --note): one reason line naming all three ways out, without the full usage dump.
function refusePendingDispatch(id) {
  process.stderr.write(`open-decision: ${id} is pending_dispatch: close with \`close --id ${id} --dispatched <task_id>\`, \`close --id ${id} --dispatched-msg <message_id>\`, or \`done --id ${id} --note <evidence>\`\n`);
  return 2;
}

// Scope copies as `{ file, e }`. `redeliver` uses the same repos as `findCard`: the marker repo (`args.cwd`) and, when main()
// set it to a different repo, the process cwd (`strayFallbackCwd`). `pickCards` keeps one winner per id.
function cardsInRepo(dir, damaged) {
  return projectScopeFiles(dir, { all: true, ...(Array.isArray(damaged) ? { damaged } : {}) }).flatMap((file) => readFile(file, { all: true }).map((e) => ({ file, e })));
}
function redeliverCards(cwd, damaged) {
  const copies = cardsInRepo(cwd, damaged);
  const primary = path.resolve(cwd || process.cwd());
  if (strayFallbackCwd && path.resolve(strayFallbackCwd) !== primary) copies.push(...cardsInRepo(strayFallbackCwd, damaged));
  return pickCards(copies);
}

// `redeliver [--id]`: every winning pending_dispatch card the program parked (answer_id present) and not yet sent. Prints one receipt line per card. Exit 0 all sent / nothing to do, 9 some failed.
// Read-only: the pending_dispatch cards by delivery failure kind (the stored dispatch_error is the only input).
function classifyUndelivered(args) {
  const winners = redeliverCards(args.cwd);
  const count = { env: 0, rejected: 0, no_error: 0 };
  for (const { e } of winners) {
    if (!isPendingDispatchEntry(e)) continue;
    if (!e.dispatch_error) { count.no_error += 1; continue; }
    count[failureKind(e.dispatch_error)] += 1;
  }
  process.stdout.write(`pending_dispatch cards: ${count.env + count.rejected + count.no_error}; ${FAILURE_KIND_LABEL.env} ${count.env}; ${FAILURE_KIND_LABEL.rejected} ${count.rejected}; no stored error ${count.no_error}\n`);
  return 0;
}

function redeliver(args, sender = sendFleet) {
  let failed = 0;
  let n = 0;
  const damaged = [];
  const winners = redeliverCards(args.cwd, damaged);
  if (args.id !== undefined && !winners.some((w) => w.e.id === args.id)) {
    reportDamaged(damaged);
    if (damaged.length) { process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
  }
  for (const { file, e } of winners) {
    if (args.id !== undefined && e.id !== args.id) continue;
    if (!isPendingDispatchEntry(e)) continue;
    if (answersOf(e).length === 0) {
      n += 1;
      process.stdout.write(`[略過] ${e.id} → ${e.executor || '(no executor)'}: no stored panel answer (answer_id), nothing to resend${e.dispatch_error ? `; dispatch_error: ${e.dispatch_error}` : ''}\n`);
      continue;
    }
    const r = sendParked(file, e.id, sender, { deadline: Date.now() + REDELIVER_BUDGET_MS });
    n += 1;
    process.stdout.write(`${receiptLine(r)}\n`);
    if (r.status === 'sent' || r.status === 'already') {
      const latest = readFile(file, { all: true }).find((x) => x.id === e.id);
      if (latest && isClosedEntry(latest)) {
        const stale = closeStaleCopies(args.cwd, e.id, file, {
          closed_at: latest.closed_at || new Date().toISOString(),
          ...(latest.closed_via ? { closed_via: latest.closed_via } : {}),
          ...(latest.dispatched_message_id ? { dispatched_message_id: latest.dispatched_message_id } : {}),
          ...(latest.dispatched_via ? { dispatched_via: latest.dispatched_via } : {}),
        });
        if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
      }
    }
    if (r.status !== 'sent' && r.status !== 'already' && r.status !== 'in_flight') failed += 1;
  }
  if (n === 0) process.stdout.write(args.id !== undefined ? `nothing to redeliver for ${args.id} (not a parked, unsent card)\n` : 'nothing to redeliver\n');
  return failed ? 9 : 0;
}

// close --id <id> --dispatched <task_id> | --dispatched-msg <message_id>: pending_dispatch -> closed. Any other state is refused (exit 2) with the reason.
function markDispatched(args, ex) {
  if (ex.dispatched !== undefined && ex['dispatched-msg'] !== undefined) return usage('--dispatched and --dispatched-msg are mutually exclusive');
  const isMsg = ex['dispatched-msg'] !== undefined;
  const flag = isMsg ? '--dispatched-msg' : '--dispatched';
  const val = isMsg ? ex['dispatched-msg'] : ex.dispatched;
  const placeholder = isMsg ? '<message_id>' : '<task_id>';
  if (ex.answer !== undefined || ex.executor !== undefined || ex.asker !== undefined || ex['awaiting-operator'] !== undefined || ex['reask-after'] !== undefined || ex.note !== undefined || ex['operator-step'] !== undefined || args.option.length || args.closeFreeText !== undefined) return usage(`${flag} ${placeholder} stands alone (no --answer/--executor/--asker/--awaiting-operator/--reask-after/--operator-step/--option/--free-text)`);
  if (!SAFE_DISPATCH_TOKEN.test(val)) return usage(isMsg ? '--dispatched-msg needs the fleet message id (letters, digits, . _ : @ -)' : '--dispatched needs the task id the dispatch returned (letters, digits, . _ : @ -)');
  const damaged = [];
  const hit = findCard(args.cwd, args.id, { all: true }, damaged);
  if (!hit) {
    if (damaged.length) { reportDamaged(damaged); process.stderr.write(`open-decision: 找不到 ${args.id}，但有卡檔損壞，該卡可能在損壞的檔裡\n`); return DAMAGED_EXIT; }
    return usage(`no such decision: ${args.id}; ${flag} only closes a pending_dispatch card`);
  }
  if (!isPendingDispatchEntry(hit.entry)) return usage(`${args.id} is ${cardState(hit.entry)}, not pending_dispatch; ${flag} only closes a card whose answer is waiting to be dispatched`);
  if (!isMsg) {
    const fleetBin = process.env.AUTOPILOT_FLEET_BIN || 'fleet';
    const shown = showTask(val, {
      run: (cmd, cmdArgs, opts = {}) => spawnSync(cmd === 'fleet' ? fleetBin : cmd, cmdArgs, {
        encoding: opts.encoding,
        env: opts.env,
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
      }),
    });
    if (!shown.ok) {
      const detail = `${shown.why || ''} ${shown.error || ''}`;
      const unknown = shown.unknown === true || shown.signal || shown.status === null
        || shown.status === 3 || shown.status === 4 || Boolean(shown.error)
        || /ETIMEDOUT|timed out|ENOBUFS|ENOENT|maxBuffer|bad json|task_id mismatch/i.test(detail);
      const head = unknown ? '狀態未知' : 'cannot read task';
      return usage(`--dispatched: ${head} ${val} (${shown.why}); the full 26-char task id is needed; the card stays pending_dispatch${unknown ? '。補救：重跑 fleet task show，或查 counts' : ''}`);
    }
    if (shown.task.state === 'cancelled') return usage(`--dispatched: task ${val} is cancelled; the full 26-char task id is needed; the card stays pending_dispatch`);
  }
  const closedAt = new Date().toISOString();
  const patch = isMsg
    ? { status: 'closed', closed_at: closedAt, closed_via: 'fleet_message', dispatched_msg_id: val, reask_at: undefined }
    : { status: 'closed', closed_at: closedAt, dispatched_task_id: val, reask_at: undefined };
  const r = patchDecision(hit.file, args.id, patch, { any: true, isOurs: isPendingDispatchEntry });
  if (r.status === 'error') { process.stderr.write(`open-decision: ${r.message}\n`); return 4; }
  if (r.status === 'absent') return usage(`${args.id} changed state meanwhile; run show --id ${args.id}`);
  const stale = closeStaleCopies(args.cwd, args.id, hit.file, patch);
  if (stale.status === 'error') { process.stderr.write(`open-decision: ${stale.message}\n`); return 4; }
  reportRelatedCards(args.cwd, { ...hit.entry, ...patch });
  process.stdout.write(isMsg ? `closed ${args.id} (dispatched-msg ${val})\n` : `closed ${args.id} (dispatched ${val})\n`);
  return 0;
}

// backfill --from <file.jsonl> [--apply]: put cards that were closed before the store kept them back as closed records. Each line:
// {id, question, answer, closed_at, [opened_at], [executor], [asker], [status], [awaiting_operator]} (the PM exports its ledger in this shape). status is
// 'closed' (default) or 'awaiting_operator_action' (closed_at is then when it was answered; no closed_at on the record); anything else refuses the batch. Default is a
// dry run that prints what would be added and writes nothing; --apply writes. A card already in the store (any status) is skipped, never
// overwritten. Any bad line -> exit 2 and nothing is written even with --apply. -> exit code.
const BACKFILL_STATUS = ['awaiting_operator_action', 'closed'];
function backfill(args, sf, root) {
  const ex = args.extra;
  const bad = ['answer', 'executor', 'asker', 'awaiting-operator', 'reask-after', 'operator-step', 'all', 'dispatched', 'dispatched-msg', 'note'].find((n) => ex[n] !== undefined);
  if (bad) return usage(`--${bad} is not a backfill argument`);
  if (typeof ex.from !== 'string') return usage('backfill needs --from <file.jsonl> (one closed card per line: id, question, answer, closed_at)');
  let raw;
  try { raw = fs.readFileSync(ex.from, 'utf8'); } catch (e) { return usage(`cannot read --from: ${e.message}`); }
  const fd = require('./lib/fleet-decision.js');
  const records = [];
  const problems = [];
  raw.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let r;
    try { r = JSON.parse(line); } catch (_e) { problems.push(`line ${i + 1}: not JSON`); return; }
    const why = !r || typeof r !== 'object' ? 'not an object'
      : typeof r.id !== 'string' || !SAFE_ID.test(r.id) ? 'id missing or unsafe'
        : !text(r.question) ? 'question missing'
          : !text(r.answer) ? 'answer missing'
            : !Number.isFinite(Date.parse(r.closed_at)) ? 'closed_at is not a date'
              : r.opened_at !== undefined && !Number.isFinite(Date.parse(r.opened_at)) ? 'opened_at is not a date'
                : r.status !== undefined && !BACKFILL_STATUS.includes(r.status) ? `status ${JSON.stringify(r.status)} is not one of ${BACKFILL_STATUS.join(' | ')}`
                  : r.awaiting_operator !== undefined && r.awaiting_operator !== null && !text(r.awaiting_operator) ? 'awaiting_operator is empty'
                    : ['executor', 'asker'].find((k) => r[k] !== undefined && r[k] !== null && !fd.isAddress(r[k]));
    if (why) problems.push(`line ${i + 1}: ${typeof why === 'string' && !['executor', 'asker'].includes(why) ? why : `${why} is not an address`}`);
    else records.push(r);
  });
  if (problems.length) { process.stderr.write(`open-decision: backfill refused, nothing written:\n  ${problems.join('\n  ')}\n`); return 2; }
  const have = new Set(projectScopeFiles(args.cwd, { all: true }).flatMap((f) => readFile(f, { all: true })).map((e) => e.id));
  const add = [];
  const skip = [];
  for (const r of records) {
    if (have.has(r.id) || add.some((x) => x.id === r.id)) { skip.push(r.id); continue; }
    const e = {
      id: r.id, question: r.question, background: null, options: null, recommendation: null, why: null, blocks: null, not_authorized: null, source: 'backfill',
      opened_at: new Date(Date.parse(r.opened_at || r.closed_at)).toISOString(), opened_by_session: null,
      status: r.status || 'closed', answer: r.answer, backfilled: true,
    };
    if (e.status === 'closed') e.closed_at = new Date(Date.parse(r.closed_at)).toISOString();
    else { e.answered_at = new Date(Date.parse(r.closed_at)).toISOString(); e.awaiting_operator = r.awaiting_operator || null; }
    if (r.executor) e.executor = r.executor;
    if (r.asker) e.asker = r.asker;
    add.push(e);
  }
  const apply = ex.apply === true;
  process.stdout.write(`${apply ? 'APPLY' : 'DRY RUN (nothing written; add --apply)'}: ${add.length} to add, ${skip.length} already in the store${skip.length ? ` (${skip.join(', ')})` : ''}\n`);
  for (const e of add) process.stdout.write(`  ${apply ? 'add' : 'would add'} ${e.id}  status=${e.status}  ${e.status === 'closed' ? 'closed_at' : 'answered_at'}=${e.closed_at || e.answered_at}  executor=${e.executor || '-'}  asker=${e.asker || '-'}  answer=${JSON.stringify(e.answer.length > 60 ? `${e.answer.slice(0, 60)}...` : e.answer)}\n`);
  if (!apply || add.length === 0) return 0;
  try {
    fs.mkdirSync(sf.dir, { recursive: true, mode: 0o700 });
    withWriteLock({ storeDir: sf.dir, lockFile: `${sf.file}.lock`, name: path.basename(sf.file), timeoutMs: 5000 }, () => {
      preserveDamagedFile(sf.file, { schema: SCHEMA, projectKey: sf.scope.project_key, identity: sf.scope.repo_identity });
      writeEntries(sf, root, [...readFile(sf.file, { all: true }), ...add]);
    });
  } catch (error) {
    process.stderr.write(`open-decision: ${error.message}\n`);
    return 4;
  }
  process.stdout.write(`wrote ${add.length} record(s) to ${sf.file}\n`);
  return 0;
}

function forwardCommand(args, sender = sendFleet) {
  const cardId = args._[1] !== undefined ? args._[1] : args.id;
  if (typeof cardId !== 'string' || !SAFE_ID.test(cardId)) return usage('forward needs <card_id>');
  const hit = findCard(args.cwd, cardId, { all: true });
  if (!hit) { process.stderr.write(`no such decision: ${cardId}\n`); return 1; }
  if (hit.entry.forward_status !== 'failed') {
    process.stderr.write(`open-decision: forward refused for ${cardId}: forward_status is ${hit.entry.forward_status || 'unset'} (only 'failed' can be retried)\n`);
    return 2;
  }
  const r = forwardToRequester(hit.file, cardId, sender, { retry: true });
  if (r.status === 'sent') {
    process.stdout.write(`forwarded ${cardId} message_id=${r.message_id}\n`);
    return 0;
  }
  process.stderr.write(`open-decision: forward failed for ${cardId}: ${r.error}\n`);
  return 9;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main, checkNotAuthorized, openDecision, closeDecisionById, closePanelAnswer, panelAnswerText, recordDecline, isDeclineAnswer, reaskDue, awaitingTextFor, deliverAnswer, parkAnswer, parkUndelivered, sendFleet, sendParked, receiptLine, failureKind, redeliver, recordCorrection, patchDecision, findCard, findDuplicateCards, findAnsweredDuplicate, cardFingerprint, normalizeFingerprintPart, projectScopeFiles, unboundCardsOf, readEntries: readFile, dueSweep, parseDue, forwardToRequester, fleetWhoami, forwardCommand, SAFE_ROOT, SCHEMA, preOpenOverreach: (...a) => require('./lib/card-overreach.js').preOpenOverreach(...a), loadPrecedentCards: (...a) => require('./lib/card-overreach.js').loadPrecedentCards(...a), clearLaneWaiting: (...a) => require('./lib/card-overreach.js').clearLaneWaiting(...a) };
