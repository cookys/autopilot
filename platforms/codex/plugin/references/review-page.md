# Review page — served root, URL scheme, server lifecycle

Index-shaped reference for the mods "visible dispatch" review pages (plan `project/plans/2026-10-03-mods-visible-dispatch.md`,
§2.5, §8 D1/D2, R4.1). Sections marked **[renderer contract]** are implemented by
`scripts/render-review-page.js` (rows B1a/B1b); the rest is implemented by `src/status/review-server.js` and
`src/status/runs-watch.js` (row B2).

## URL scheme

`http://localhost:<port>/<project_key>/<date>/<job>/current/` — `current` is a symlink to the newest immutable
version directory `v-<published_at>/`; `http.server` follows it. The host root `http://localhost:<port>/` is a
static project index (one row per `project_key`: display name, last `published_at`, decisions needed). It is a
directory page, not a cockpit. `project_key` is `sha256(repo_identity)[0:16]`, computed only by the CLI
(`src/status/project-key.js`). **[renderer contract]**

## Served root and durability (D1)

- Served root: `<autopilot_home>/review/` (`autopilot_home` = `$HOME/.autopilot`, or the parent of
  `AUTOPILOT_SESSION_MODE_DIR` when set; see `src/status/live-pointer.js`). One subdirectory per project:
  `<autopilot_home>/review/<project_key>/`. Never served from a checkout.
- Originals and bundled assets (`<job>/assets/<sha256[0:12]>.<ext>`) live there durably; default retention is
  90 days (`render-review-page.js --reap --days`). **[renderer contract]**
- Git keeps only `compare-record.json` plus previews of at most 200 KB under `evidence/<date>-<job>/`.
- Pages are generated only from JSON by `scripts/render-review-page.js`; HTML is self-contained with relative URLs;
  unknown values render as unknown, never 0. **[renderer contract]**

## Job phase (`model.json` `phase`)

Additive field of `review-job-model/1`: `phase: { code, label, source } | null`. **[renderer contract]** Sources, in order:
(0) the live phase of the `controller_progress_receipt` and (1) a valid campaign entry of the `task_status_receipt`
(`evidence.campaigns[].phase`; terminal campaigns only) -> `source: "campaign"`, `label` = the zh-TW word for the
`CAMPAIGN_STATES` value (unknown value -> the raw code); (1b) the stage a session declared on its session-mode marker
(`stage` set by `stage-advance.js`) -> `source: "session"`, `label` = the stage node id; (1c) the session task in progress -> `source: "task"`,
`code` = the task id, `label` = `做：<subject>` (subject collapsed to single spaces and cut to 40 characters, the 40th being `…`).
The task comes from the scope's session-task files (same project, same 24 h window and same marker-root binding as `planned`);
several in progress -> the newest session file, then the highest `started_seq`; none in progress -> this source is skipped. The
watcher feeds it as `taskPhase: {id, subject}` and records a `session_task_phase` source row; the in-progress task is part of the
watch change signature, so marking a task `in_progress` or `completed` republishes `model.json`. (2) else the first still-open
deliverable of the `controller_progress_receipt` -> `source: "deliverable"`, `label` = `做 <id>`; (3) else `null`. Nothing is
invented: a live (non-terminal) campaign phase is not reachable by the renderer (no `root_run_id` -> campaign id mapping), so an
in-progress run with no frozen progress receipt, no marker phase and no task in progress has `phase: null`. The page shows
`階段：<label>` as a chip next to the conclusion; consumers (the live band) read `phase.label`.

## Two-axis chips (A12)

The execution axis and the acceptance axis never merge. **[renderer contract]**

| Axis | Source value | Chip |
|------|--------------|------|
| Execution | `running` | `RUNNING` |
| Execution | `exited` | `EXITED` |
| Execution | `unknown` | `UNKNOWN` |
| Acceptance | `accepted` | `ACCEPTED` |
| Acceptance | `rejected` | `REJECTED` |
| Acceptance | `unknown` | `PENDING` |
| Acceptance | `accepted` with `can_close=false` | `ACCEPTED · 未收尾` |

Index first line, axes listed separately:
`執行 RUNNING n · EXITED n · UNKNOWN n ｜ 驗收 ACCEPTED n · REJECTED n · PENDING n`.
The acceptance axis comes only from `autopilot status task --root-run-id` (`task_status_receipt`).

## One host, one server

- One `python3 -m http.server --bind 127.0.0.1 <port> --directory <autopilot_home>/review` per machine.
  It binds 127.0.0.1 only; the bind address is not configurable.
- Port: `<autopilot_home>/config.json`, key `review.port` (integer 1..65535, default `8787`). The file has no
  central schema; each reader reads it directly. Example: `{"review": {"port": 8787}}`.
- Started by the project watcher (`autopilot status runs --watch`) at startup via `ensureReviewServer`, fail-open
  (a failure is one line in the watcher log). It is detached, not the watcher's child: the watcher's `--idle-exit`
  and `--stop` do not stop it.
- Single instance: the server process holds `flock` on `<live>/review/server.lock` (same `sh -c 'exec 9>lock;
  flock -n 9 || exit 75; exec …'` shape as the watcher). Already held means no second server; the holder pid is
  read from `<live>/review/server.json` (`pid`, `port`, `root`, `started_at`). Log: `<autopilot_home>/review/server.log`.
- Port busy (another process listens on it): stderr `review server: port busy`, status `port_busy`, no other
  port is tried. Missing `python3` or `flock`: named status, no throw.
- Opt out: `AUTOPILOT_REVIEW_SERVER_AUTOSTART=0` (tests export it via `hooks/tests/lib.sh`).
- Manual ensure / stop: `node src/status/review-server.js ensure` and `node src/status/review-server.js stop`.
  Stop checks `/proc/<pid>/cmdline` is that http.server for that root and port before SIGTERM; a pid that is not
  the server is refused (exit 1); a server that does not exit prints `still running pid N` and exits 1.
- Lock order, when the renderer publishes: project `<live>/review/<project_key>.index.lock` first, then host
  `<live>/review/root-index.lock`; never the reverse. **[renderer contract]**

## Remote viewing (reverse proxy; auth and TLS are the proxy's job)

autopilot does not bind LAN, does not do auth, does not do TLS. Plain HTTP on a shared network exposes every
project's review pages to anyone who can reach the port, which is why the server stays on 127.0.0.1. To view from
a phone or another machine, put your own proxy in front:

- Tailscale: `tailscale serve --bg 8787` (tailnet-only HTTPS to localhost:8787).
- Caddy: `reverse_proxy 127.0.0.1:8787` inside a site block that carries your TLS and auth.
- SSH: `ssh -L 8787:127.0.0.1:8787 <host>`, then open `http://localhost:8787/` locally.

Replace 8787 with your `review.port`.

## Image-review seat rule

Images shown to the owner are screenshotted and looked at by the implementer before delivery. Every image in a
compare page is first viewed by an independent image-review seat (`model: sonnet`), one image at a time, with a
written record in `compare-record.json` `image_review` (lesson: a leaf once accepted an all-black frame). The seat
is a procedure, not a gate; the page lists the record and renders no verdict. **[renderer contract]**

## Watcher inputs (mods P1W WATCH-A)

The project watcher feeds the page and the band five inputs beyond runs / task / progress, each in its own module under
`src/status/` and each "not provided" on any mismatch (wrong root, wrong repo, stale, corrupt). **[renderer contract]**

- planned (`planned-input.js`): campaign scope = the controller receipt's deliverable list (`deliverable_titles[id]` when
  present); other scopes = the union of `<live>/tasks/<sid>.json` of this project's sessions whose unexpired marker root equals
  the scope root (no marker = unbound), within 24 h, by `first_created_at`. Display-only: never a denominator.
- decisions (`decision-input.js`): `<git-common-dir>/autopilot/decisions/<scope_key>.json`, schema `autopilot.decision/2`: one file per scope holding
  EVERY open question in `decisions[]` (`id`, `question`, `background`, `options[{label, description}]`, `recommendation`, `why`, `blocks`, optional `not_authorized` (why the owner must decide and depth-0 may not; shown as 為什麼要你決定 / Why you, absent when not given), `source`,
  `opened_at`, `opened_by_session`, optional `category` (one of the seven kinds that reach the operator; set by `open --category`, required there), hook-set `origin`). Written by `scripts/open-decision.js open|close --id|show` (depth-0 adds an entry at a DOA question; `open` prints
  the new id and never overwrites another entry; `show --json` exits 0 when any is open, 1 when none). The model.json carries them as `decisions[]` (oldest first,
  each with `stale` / `age_s`; `needs_decision` = non-empty); the page prints each in full; the live pane draws them as cards on its 待決 tab (the 現況 tab keeps one summary row that points there). Each entry in `decisions[]` carries `id`, `question`, `background`, `options`, `recommendation`, `why`, `blocks`, `not_authorized`, `source`, `opened_at`, `stale`, `age_s`, `orphaned` and `origin` (`ask_user_question` when the ask-decision hook opened it: its own dialog answers it, so the pane does not offer to answer it; otherwise `null`).
  An entry is ignored when its file's project_key / repo_identity / root differ or its `opened_at` is in the future beyond a small slack. Older than 7 days it is still shown, with `stale:true` and 「已等 N 天」: age never hides a question, only `close --id` ends it. `close` keeps the entry (`status: closed`, `closed_at`, `answer`; fields in `schemas/decision.schema.json`), so the entry being in the file never means the card is open: this reader skips `closed` entries. An answered card whose last step is the operator's own is `status: awaiting_operator_action`; it is not in `decisions[]` (it is not a question) but in `awaiting_operator[]` of the model.json, and the live pane draws it as its own 要你處理 row. `open --operator-step` stores optional `operator_steps` (string[]). CLI `close --answer` and a `[待決回覆]` panel answer always set a `--kind step` card (and any card with `operator_steps`) to `awaiting_operator_action` and `awaiting_operator` to those steps joined by newlines, unless the answer is a decline or `close --answer` passed an explicit `--awaiting-operator` (that text wins); a step card with neither field uses its question text as the step, and `show` displays that question text when an awaiting card has no `awaiting_operator`. A decline (`現在不方便`, `晚點`, `稍後`, `今天不行`, `not now`, `later`) does not close the card: `status` stays `open`, `last_answer` is that text, `reask_at` is when to ask again (default four hours; `close --reask-after <4h|30m|1d>` overrides). `show` prints `reask_at` and lists a card whose `reask_at` is already past first, with the marker `re-ask due`. No new status value. An answered card that has an executor is `status: pending_dispatch` (`close --answer --executor` prints the dispatch JSON and sends nothing; `close --dispatched <task_id>`, `close --dispatched-msg <message_id>`, or `done --note <evidence>` closes it): also not a question, in `pending_dispatch[]` of the model.json, shown on the review page as 「答案已出、待派工」 (its own paragraph under 結論; chosen over folding it into 「待你動手」 because the next step is the caller's dispatch, not the operator's) and on the live pane as its own 要你處理 row.
  Panel send step (F4): when the owner presses send, the answered cards enter a 10 s undo window and nothing is registered in it (PM 2026-12-23, 01MAHJ9DP4NJ91ZB3VJ0AG12VJ: a press of u leaves nothing claimed, and an answer changed inside the window is the only one registered — 先答先贏). When the window ends, the send (mods/live/decideundo.ts sendNow) starts `scripts/decision-claim.js <card_id> --option <label> | --free-text <text>` for each first answer beside the prompt, in the background, never awaited (its `CLAIM_SCRIPTS`, argument vector, no shell, 8 s process limit), which wraps `lib/fleet-decision.js claim()` and prints `{ok, answer_id, reason}`; the line goes out without an `｜<answer_id>` field (the field `hooks/advisory-relay.js` verifies is absent means not courier-closed), and a claim that fails after the send (not ok, timed out, no script) takes the card's sent mark back, so the card is shown not sent and can be sent again; a correction line is never claimed.
  Store fields a reader (patrol, the panel) may rely on, all on the entry: `status` (`open`, absent = open; `awaiting_operator_action`; `pending_dispatch`; `closed`), `answer` (verbatim text, null = withdrawn), `closed_at` (ISO UTC, when status became closed), `answered_at` (when an awaiting card was answered), `executor` and `asker` (fleet addresses `namespace/courier/member`; `open --executor/--asker` or `close --answer --executor/--asker`), `awaiting_operator` (the step the operator must do; a step card without it uses its question text as the step in display), `operator_steps` (string[], optional, set by `open --operator-step`), `last_answer` and `reask_at` (optional; a decline stays `open`), `pending_dispatch_at` (ISO UTC, when status became `pending_dispatch`; patrol flags a card still `pending_dispatch` 30 minutes later by reading `status` + this), `dispatched_task_id` (set by `close --dispatched`), `dispatched_msg_id` (set by `close --dispatched-msg`), `closed_via` (`fleet_message` on `close --dispatched-msg`, `done_without_dispatch` on `done --note`), `done_note` (trimmed `--note` from `done`), `backfilled: true`, `kind` (`decide` | `go` | `remind` | `step` | `look`; absent = an ordinary decision card), `due_at` (ISO UTC, set by `open --due <ISO time | +4h | +1d>`; absent = no date). `schemas/decision.schema.json` validates them.
  Dated cards (PM 01M78866 item c): `src/status/scope-key.js` `dueState(card, now)` -> `none` | `not_due` | `due` is the one judgement. `decision-input.js` adds `due_at` + `due_state` to the view of a dated card only (and `kind` when stored), lists `due` cards first and `not_due` cards last; a not-yet-due card is not a pending question, so a count of 待決 leaves it out (`show` prints it on its own `not yet due: N` line, marked `due <local time>`; a due one is marked `due now`). The decision part of the watch change signature carries `due_state`, so a card that becomes due republishes the page without a file change. A `--kind remind` card has no options and is answered with `open-decision.js done --id <id>`. `open-decision.js due-sweep` (and the watcher, every tick, into its log) prints `DUE <id> <title>` once per card per `due_at`, recorded in `<decisions dir>/<project_key>.due-sweep.state`. CLI decide cards (kind absent or `decide`; `go` / `remind` / `step` / `look` and library `openDecision()` are exempt) must be one question: `--question` has exactly one `？` or `?`, `--title` is a question (contains `？` or `?`, or ends with `嗎`) within 20 characters, and `--recommendation` is a choice that starts with an option label and does not end with `？` or `?` (`--free-text`: the question-mark rule only). `--premise-source <file>` and `--premise-inferred` (open only): if the file contains `inferred` or `推算` (case-insensitive), or the flag is set, `--question` or `--background` must say `推算` or `inferred`.
- compare (`compare-input.js`): `<git-common-dir>/autopilot/compare/<root>/*.json` through the renderer's `loadCompare`;
  the unbound scope reads nothing; the writer is a guidance row (W2e-g), so the manifest says `installed:false`.
- marker stage (`phase-input.js`): `size`, `urgent`, `level`, `stage`, `stage_set_at`, `unit` and `review_families` (§2.9 fields; a marker without a valid `stage` is ignored) of unexpired markers of this scope; newest `stage_set_at` wins. Precedence:
  campaign live phase > valid campaign receipt phase > marker stage > first open deliverable.
- sources manifest (`sources-manifest.js`): `<live>/runs/sources/<scope_key>.json`, `autopilot.sources/1`, one
  `{installed, enabled, how}` per source, derived from `hooks/hooks.json`, script presence and knobs (env and
  `~/.autopilot/config.json`). Renderer: input present = wired; installed and enabled with no input = the original empty
  text; not installed or disabled = 來源未接. Without a manifest (old `model.json`) the old inference holds.
