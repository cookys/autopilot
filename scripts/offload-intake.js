#!/usr/bin/env node
'use strict';
// Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: clear the repo-selecting git env (GIT_DIR,
// GIT_WORK_TREE, ...) before any argument or git call — the intake's repo binding and
// base resolution must answer THIS host's clone (the cwd), not a caller's leaked repo.
// Contract and rationale: lib/git-env-sanitize.js.
if (require.main === module) require('./lib/git-env-sanitize').gitEnvSanitize();

// offload-intake.js — build-host intake adapter for ctl dispatch offload
// (plan project/plans/2026-12-20-ctl-dispatch-offload.md §0/§4/§5(e); the ctl-side
// contract — payload shape, terminal-line grammar, [offload:json] artifact — is the
// "offload to the build host" comment block in scripts/dispatch-hetero.sh).
//
// Usage:  offload-intake.js <fleet-task-id>
//
// What it does, in order:
//   0. Executor seat proof by a REAL WRITE: after the task is read and the payload
//      validated (step 1), and before any engine or gate command runs, one
//      `fleet task update <id> "offload-intake: 已接單 <run_id|task id>"` goes through
//      the same write path as the final report. Refused or failed → print
//      `fleet 認不出席位，不開始派工` plus fleet's first reply line on stderr, exit 2;
//      the engine never runs and the task is left with no record of the attempt.
//   1. `fleet task show <id> --json` — the payload JSON is the LAST line of the task
//      text (title + body), one line, verbatim, except for the one Fleet-Task trailer
//      fleet appends after it when it creates a real task
//      (`Fleet-Task: <26-char uppercase alnum id>`, optionally followed by
//      ` (put this line as a git trailer on commits for this task)`): that exact line,
//      at most one, is skipped before taking the payload line, and its id must equal
//      the task being accepted. The task text is read ONLY from the hub's copy of the dispatch message
//      (`fleet message verify <task> --json`, `.content`); this host's `body` is never
//      parsed. A failed or truncated hub read is retried — at most 2 more reads, 5 s apart,
//      OFFLOAD_INTAKE_RETRY_MS overriding the wait — and then declined with the reason.
//      Unreadable task, no parseable payload
//      line, `schema != 1`, an unknown `kind`, or a missing required field is a
//      DECLINE: the reason is written on the task and exit is 2, and neither a rail
//      nor a gate run is ever started. Two kinds share this envelope and the repo
//      binding below: "hetero_dispatch" (steps 3-5, the full rail run — required
//      fields branch, base, and a brief — inline `brief` or `brief_ref`) and
//      "hetero_ctl_gate" (the GATE kind, documented after the exit codes — required
//      fields commit, repo, commands).
//   2. Repo binding: the adapter runs in THIS host's clone of the payload's repo —
//      the git root of the cwd (or OFFLOAD_INTAKE_REPO_ROOT). The payload's
//      `base_sha` (or `base` ref when base_sha is absent) must resolve in that clone.
//      The sender posts the ticket and pushes the base seconds later, so an absent
//      sha is usually a push that has not landed, not a wrong repo: `git fetch
//      --no-tags origin` runs, then — while the clone could still receive the object,
//      i.e. the payload carries no repo or its origin owner/name equals the payload's
//      repo — 20 s and fetch again, at most 4 fetches (OFFLOAD_INTAKE_FETCH_RETRY_MS
//      overrides the wait). A failed fetch counts as one attempt and is retried the
//      same way; a clone whose origin is a DIFFERENT repo never gains the object, so
//      it keeps the single fetch it always had and never waits. Still unresolvable →
//      the reason says which of the three it is (not on origin after N fetches / git
//      fetch origin failed, rc and first error line / no origin remote) → DECLINE
//      (exit 2); the adapter never clones a repo by itself.
//   3. The brief is written byte-for-byte to a scratch prompt file (the inline
//      `brief` is the contract; when `brief_ref` carries it, `fleet fetch` retrieves
//      the full artifact — a truncated body is never run).
//   4. `scripts/dispatch-hetero.sh` is run with the payload's fields mapped to rail
//      flags — --branch, --base, --runner, --model, --endpoint, --effort, --size,
//      --timeout (timeouts.wall), --idle-timeout (timeouts.idle), --hard-timeout
//      (timeouts.hard), --publish-branch, --run-id (payload.run_id, so the result
//      JSON's run_id binds to the ctl's submitted round) and --prompt-file. Every
//      other payload field is IGNORED (unknown fields are never spliced into the
//      command line). payload.endpoint (a NAME, never an address — anything else is
//      declined) is judged against THIS host's own endpoint registry, with exactly
//      three outcomes: ACCEPT (isLocalEndpointName holds → the name is relayed as
//      --endpoint; the rail's data-class checks still run against it, this is not a
//      bypass), REMAP (unknown here, but payload.local_only is set and the payload's
//      model is served by exactly ONE local endpoint of this host → that endpoint is
//      used instead, with a note on stderr), or DECLINE (the known local endpoint
//      NAMES go on the task — names only, never URLs). An endpoint payload implies
//      runner cc-shim (a payload runner of any other name is declined).
//      Before the rail starts, the payload's `task` id (a 26-char fleet task id) is
//      probed against `fleet lock list --json`: when `digest:<task>` is ACTIVE and its
//      holder equals the SENDING host's courier (the offload task's requester address),
//      only this dispatch's child process runs with AUTOPILOT_REFILL_CHILD=1 — the
//      existing "the wrapper already holds the lock" marker. The sender holds the
//      per-ticket digest lock for the whole run (Fleet-Task 01MA3KT48NYV9H48F120K2QM96),
//      and a child re-acquire answers lane_busy (exit 75) against the very host that
//      sent the work. No ACTIVE row, a failed or unreadable `fleet lock list` answer, a
//      holder that is someone else, or a payload without a usable 26-char task id: the
//      child environment gets NO marker — any inherited AUTOPILOT_REFILL_CHILD is
//      scrubbed so another dispatch (different run_id / holder) is still refused
//      by the rail's digest lock. No environment variable beyond that marker is
//      added or changed.
//      The rail's
//      stdout is the complete result JSON (frozen contract); a rail crash that emits
//      none is published as a synthetic `failure` document so the ctl still receives
//      a complete-result artifact. A NON-committed result is normalized to the
//      frozen-contract shape before upload (normalizeNonCommittedResult: branch and
//      commit null, runner/model/base/counts filled from the payload, a run_id the
//      rail stripped re-bound to the payload's round, a MISSING error replaced by a
//      one-line human reason — lane_busy names the digest lock and its holder — any
//      error the rail did give kept verbatim; un-normalized, the ctl's validator
//      would answer bad:run_id_missing and mask the reason as offload_result_invalid);
//      a committed result ships byte-identical.
//   5. After the rail ends, on the SAME task, in this order (the ctl reads both):
//      a. `fleet upload <result.json> --summary …` → ref (sha256);
//      b. the terminal receipt line via `fleet task comment` (never the progress
//         field: the next report and the close in (d) replace it), grammar
//         `[dispatch:offload-intake] <run_id> <status> sha=<sha|-> log=<path|->`
//         — sha only for status=committed (the result's commit), else `-`;
//      c. the `[offload:json] <ref>` comment via `fleet task comment`;
//      d. `fleet task close`: the task is handed back to its requester. Last on EVERY
//         path (declined, failed and gate runs too): a ctl that reads a closed task
//         takes what is on it as final.
//
// Exit codes:  0 = a rail run was relayed (the receipt pair is posted; the outcome
//                status lives on the task and in the artifact, not in this exit code)
//              1 = intake error after the rail ran (upload/terminal-line/comment
//                failure — the receipt pair is incomplete; the reason is on the task
//                and the ctl refuses, never falls back)
//              2 = declined (the rail was NOT run; the reason is on the task — a seat
//                refusal is the exception: 席位被拒時單上不會有紀錄)
//              64 = usage error
//
// kind "hetero_ctl_gate" (the ctl's tip-verify / suite gate — the ctl never runs its
// gates locally). The payload carries repo (string, the ctl's origin url, empty
// when it has none), commit, commands, and (current shape) bundle_ref — the fleet
// ref of a git bundle carrying the tip. For one such task:
//   1. `commit` (a 40- or 64-hex OBJECT ID — a named ref like HEAD or a branch
//      would resolve in any local clone to the host's own state, so it is
//      DECLINED before the clone probe), `repo` (string), `commands` (non-empty
//      array of command lines) are required; otherwise DECLINE as above.
//   2. With bundle_ref: `fleet fetch` it into the scratch dir, `git bundle verify`
//      it, fetch it into the throwaway ref refs/offload/<commit>, and require the
//      ref to resolve to exactly `commit` — any failure DECLINEs (no gate runs, no
//      local fallback). The temp ref is deleted after the run, only that exact
//      full ref name. Without bundle_ref (legacy), the commit must resolve in this
//      host's clone — the same fetch-until-present rule as the dispatch kind (a stale
//      clone of the SAME repo passes after one of up to 4 fetches; a clone of a
//      DIFFERENT repo never gains the commit and fetches only once) — otherwise
//      DECLINE (the payload's repo is not a known clone here; the adapter never
//      clones).
//   3. `git worktree add --detach <scratch>/gate-wt <commit>` — a throwaway
//      worktree of the host's OWN clone checked out at the payload's commit.
//   4. payload.commands run IN ORDER in that worktree, each under
//      `setsid timeout --kill-after=5 <sec> bash -c <cmd>` (the same group-kill
//      construction as the local tip-verify). ONLY the payload's command array is
//      executed — no other payload field is spliced into a command. Per-command
//      deadline 1800 s (OFFLOAD_INTAKE_GATE_TIMEOUT overrides in seconds); the
//      first non-zero rc stops the run and IS the verdict. A command whose tests never
//      started (notRunLine in lib/tip-verify-verdict.js) is named in a `[ctl-gate]
//      not_run <line>` comment ahead of the verdict; if nothing else failed the verdict
//      is rc=125, never 0. The ctl reports it as verify_env_error. So is a command that
//      says some of its tests did not run, or ends 127 on a missing program.
//   5. Answer on the SAME task: the verdict comment `[ctl-gate] rc=<n>` is written
//      FIRST (the ctl parses exactly that line), then the intake's own terminal
//      line `[dispatch:offload-intake] <run_id|-> gate rc=<n> sha=<commit> log=-`,
//      also a comment, then the close. The throwaway worktree is removed after the run.
//      A gate that cannot even be checked out posts NO [ctl-gate] line (nothing
//      ran): the error goes on the task and the exit is 1 — the ctl reads no
//      verdict and refuses, never falling back to a local run.
//
// Test seams (env):  AUTOPILOT_FLEET_BIN / FLEET_BIN (default `fleet`) ·
//   OFFLOAD_INTAKE_DISPATCH_BIN (default <this dir>/dispatch-hetero.sh) ·
//   OFFLOAD_INTAKE_REPO_ROOT (default: the git root of the cwd) ·
//   OFFLOAD_INTAKE_GATE_TIMEOUT (per-command gate deadline, seconds; default 1800) ·
//   OFFLOAD_INTAKE_RETRY_MS (hub re-read wait, ms; default 5000 — tests use 0) ·
//   OFFLOAD_INTAKE_FETCH_RETRY_MS (base-not-here fetch wait, ms; default 20000 — tests
//   use 0).
// Test: scripts/offload-intake.test.sh (fake fleet + fake rail stubs; rail happy
// path, wrong-kind decline, unknown-repo decline, gate pass / gate fail / gate
// unknown-repo / gate non-hex-commit decline, hub text / re-read, base-pushed-late
// fetch retry) and
// hooks/tests/dispatch-hetero-ctl-no-local-gate.test.sh (the
// ctl side end-to-end: the fake fleet hands the payload to this real adapter).

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
// This host's own endpoint registry — the executor's judgment of payload.endpoint is
// made HERE, never by re-reading the ctl's endpoint configuration.
const { isLocalEndpointName } = require('./lib/data-class-policy');
const { localEndpoints } = require('./lib/cn-model-dispatch-gate');
const modelPool = require('./lib/model-pool');
const { notRunLine, partialNotRun, missingProgramLine } = require('./lib/tip-verify-verdict');

const ROLE = 'offload-intake';
const SCHEMA = 1;
const KIND = 'hetero_dispatch';
const GATE_KIND = 'hetero_ctl_gate';

// Public repos whose owner/name a --publish-branch push must never target
// (01MATMAXSK): derived, not hand-written, from
//   gh api 'users/cookys/repos?per_page=100' --jq '[.[]|select(.private==false)|.full_name]'
// (gh was not installed on this seat, so the same unauthenticated API query was
// run with curl; .private is the authority either way — hangar, private, is
// correctly absent). Keys are 'owner/name' lowercased; repoOwnerName() already
// lowercases. Regenerate from the query above when the public set changes —
// never hand-add a repo here.
const PUBLIC_REPO_ALLOWLIST = new Set([
  'cookys/1cat-vllm',
  'cookys/ai-coding-slides',
  'cookys/arduino-esp32',
  'cookys/autopilot',
  'cookys/claude-statusline',
  'cookys/codeforge',
  'cookys/cordova-plugin-file-opener2',
  'cookys/cordova-plugin-googleplus',
  'cookys/esp8266-restclient',
  'cookys/fluffos',
  'cookys/hangar-bridge',
  'cookys/model-dyno',
  'cookys/mudgate',
  'cookys/nvdriver',
  'cookys/onboarding-playground',
  'cookys/parse-push-plugin',
  'cookys/rustping',
  'cookys/sglang-qsa-nvfp4-kv',
  'cookys/turing-sm75',
  'cookys/universal-pitch-skill',
]);

// payload.endpoint must be a NAME (llmgw), never an address: a URL, a
// user@host string or anything carrying /, :, @ or whitespace is declined.
const ENDPOINT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// --- seams -------------------------------------------------------------------

const FLEET_BIN = process.env.AUTOPILOT_FLEET_BIN || process.env.FLEET_BIN || 'fleet';
const DISPATCH_BIN =
  process.env.OFFLOAD_INTAKE_DISPATCH_BIN || path.join(__dirname, 'dispatch-hetero.sh');
const REPO_ROOT_SEAM = process.env.OFFLOAD_INTAKE_REPO_ROOT || '';

let SCRATCH = '';
let FAILED = false; // post-rail failure (upload/terminal-line/comment) — exit 1 path
let IS_OFFLOAD_TASK = false; // the task carries one of our two payload kinds

function usage() {
  process.stderr.write('usage: offload-intake.js <fleet-task-id>\n');
  process.exit(64);
}

function cleanup() {
  if (SCRATCH) {
    try { fs.rmSync(SCRATCH, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function run(cmd, args, opts = {}) {
  const sopts = {
    encoding: 'utf8',
    // timeoutMs 0 = no timeout (the rail call); unset falls back to 30 s.
    timeout: opts.timeoutMs === 0 ? undefined : opts.timeoutMs || 30000,
    maxBuffer: 64 * 1024 * 1024,
    cwd: opts.cwd || process.cwd(),
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
    env: opts.env || process.env,
  };
  if (opts.killSignal) sopts.killSignal = opts.killSignal;
  const r = spawnSync(cmd, args, sopts);
  return {
    rc: r.status === null ? (r.signal ? 128 + sigNo(r.signal) : 1) : r.status,
    out: r.stdout || '',
    err: r.stderr || '',
    error: r.error || null,
  };
}

function sigNo(sig) {
  const table = { SIGKILL: 9, SIGTERM: 15, SIGSEGV: 11, SIGABRT: 6, SIGHUP: 1, SIGINT: 2 };
  return table[sig] || 1;
}

// --- bounded waits (the two "it may just not have landed yet" retries) ---------------
// This script is single-shot with no event loop to interleave, so the wait blocks the
// thread on purpose: nothing else may run while a push we are waiting for lands.
function sleepMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(Math.floor(n), 2147483647));
}

// git's error text can echo the remote's userinfo back, and a decline reason goes on
// the task: `://user:pass@host` never leaves the host.
function redactCredentials(s) {
  return String(s === undefined || s === null ? '' : s).replace(/:\/\/[^/\s]*@/g, '://');
}

function retryMs(envName, raw, dflt, hi) {
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0 && n <= hi) return n;
    process.stderr.write(`offload-intake: warn: ${envName}=${raw} is not an integer in 0..${hi}; using the ${dflt} ms default\n`);
  }
  return dflt;
}

// How long to wait before the next re-read of an empty task body.
function bodyRetryMs() {
  return retryMs('OFFLOAD_INTAKE_RETRY_MS', process.env.OFFLOAD_INTAKE_RETRY_MS, 5000, 600000);
}

// How long to wait before the next fetch of a base that is not here yet.
function fetchRetryMs() {
  return retryMs('OFFLOAD_INTAKE_FETCH_RETRY_MS', process.env.OFFLOAD_INTAKE_FETCH_RETRY_MS, 20000, 600000);
}

function fleet(args, timeoutMs) {
  const r = run(FLEET_BIN, args, { timeoutMs });
  if (r.error) process.stderr.write(`offload-intake: ${FLEET_BIN} ${args[0]} ${args[1] || ''} failed to start: ${r.error.message}\n`);
  return r;
}

// --- executor seat proof (a real write on the task, pre-engine guard) ---------------
// whoami reads registration, but writes check process origin: outside the seat's tree
// whoami can pass while writes fail; for non-Claude seats the reverse can happen.
function acceptOnTask(taskId, runId) {
  const rid = cleanToken(runId) || taskId;
  const line = `offload-intake: 已接單 ${rid}`;
  const r = fleet(['task', 'update', taskId, line], 60000);
  if (r.rc !== 0) {
    const why = firstLine(r.err || r.out) || `task update rc=${r.rc}`;
    process.stderr.write(`offload-intake: fleet 認不出席位，不開始派工 (${why})\n`);
    cleanup();
    process.exit(2);
  }
  return line;
}

function git(repoRoot, args, timeoutMs, extraConfig) {
  const pre = extraConfig ? [...extraConfig.flatMap((kv) => ['-c', kv])] : [];
  let env = process.env;
  if (extraConfig) {
    // The ambient GIT_CONFIG_* / GIT_ALLOW_PROTOCOL set (protocol.*.allow=never)
    // would override a -c flag for file transports; scrub them for bundle fetches.
    env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k === 'GIT_CONFIG_COUNT' || k === 'GIT_ALLOW_PROTOCOL' || k.startsWith('GIT_CONFIG_KEY_') || k.startsWith('GIT_CONFIG_VALUE_')) {
        delete env[k];
      }
    }
  }
  return run('git', [...pre, '-C', repoRoot, ...args], { timeoutMs: timeoutMs || 15000, env });
}

// --- decline path (pre-rail): reason on the task, exit 2, rail never starts ---

function decline(taskId, runId, reason) {
  const rid = cleanToken(runId) || '-';
  process.stderr.write(`offload-intake: declined: ${reason}\n`);
  // The reason first: the ctl stops waiting at the declined line and reads the reason in that same look.
  post(taskId, `offload-intake declined: ${reason}`);
  post(taskId, `[dispatch:${ROLE}] ${rid} declined sha=- log=-`);
  // Only an offload child is handed in. A task that never carried one of our payloads (this adapter
  // run on the wrong id) is somebody's work: it gets the refusal, its state stays what it was.
  if (IS_OFFLOAD_TASK) reportTaskBack(taskId, `offload-intake: 拒接：${reason}`);
  cleanup();
  process.exit(2);
}

// Everything the ctl reads is a COMMENT. A task's progress is one string that the next report
// replaces, and closing the task replaces it too: a receipt kept there was gone before the ctl looked
// (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R). Comments only accumulate, and a ctl of any age reads them.
// fleet refuses a comment over 4,000 bytes. Returns '' when it is on the task, else why not.
function post(taskId, text) {
  let t = String(text);
  if (Buffer.byteLength(t) > 3900) t = Buffer.from(t).subarray(0, 3900).toString('utf8').replace(/\uFFFD+$/, '') + '…';
  const r = fleet(['task', 'comment', taskId, t], 60000);
  if (r.rc === 0) return '';
  const why = `fleet task comment failed (rc=${r.rc}): ${firstLine(r.err || r.out)}`;
  process.stderr.write(`offload-intake: warn: ${why}\n`);
  return why;
}

// The terminal receipt line. When it is refused, once more without the log path, the only free text on it.
function postReceipt(taskId, line) {
  const why = post(taskId, line);
  const bare = line.replace(/ log=\S+$/, ' log=-');
  return why && bare !== line ? post(taskId, bare) : why;
}

// --- fleet task read ----------------------------------------------------------

function firstLine(s) {
  return String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
}

function parseTaskShow(stdout) {
  const whole = tryParse(stdout);
  if (whole) return whole;
  for (const line of String(stdout || '').split('\n')) {
    const t = line.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      const j = tryParse(t);
      if (j) return j;
    }
  }
  return null;
}

function tryParse(s) {
  try {
    const j = JSON.parse(String(s || ''));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

// Parse a rail's stdout into its result document. The rail normally prints only
// the result JSON, but a re-dispatched cloud engine first prints hint lines
// (`engine_unavailable: …` / `actual_engine: …`) and prints the result JSON
// last. First try the whole output as before; if that fails, only the LAST
// non-blank line is considered, and only when it parses on its own to an
// object (not an array) carrying a string `status`. Anything else is null —
// never guess, never scan earlier lines — so the caller falls back to the
// synthetic failure document.
function parseRailResult(stdout) {
  const whole = tryParse(stdout);
  if (whole) return whole;
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let j;
    try {
      j = JSON.parse(lines[i]);
    } catch {
      return null;
    }
    if (j && typeof j === 'object' && !Array.isArray(j) && typeof j.status === 'string') {
      return j;
    }
    return null;
  }
  return null;
}

function taskObject(doc) {
  return doc && typeof doc.task === 'object' && doc.task !== null ? doc.task : doc;
}

// BODY_REREADS: how often a failed hub read of the task text is retried. bodyMissing only
// words the decline: it tells an empty local copy apart from a plain hub failure.
const BODY_REREADS = 2;

function bodyMissing(t) {
  const landed = (v) => typeof v === 'string' && v.trim() !== '';
  return !landed(t && t.body) && !landed(t && t.description);
}

// The task id is the dispatch message id, and the hub keeps that message after this
// host's recent-message store has dropped it. A truncated or mismatched copy is not used.
function textFromHub(taskId) {
  const r = fleet(['message', 'verify', taskId, '--json'], 30000);
  if (r.error || r.rc !== 0) {
    return { text: null, why: `rc=${r.error ? 'spawn' : r.rc}: ${redactCredentials(firstLine(r.err || r.out))}` };
  }
  const doc = parseTaskShow(r.out);
  if (!doc || typeof doc.content !== 'string' || !doc.content.trim()) return { text: null, why: 'no content' };
  if (doc.truncated === true) return { text: null, why: 'content is truncated' };
  if (doc.message_id !== taskId) return { text: null, why: 'answer is for another message' };
  return { text: doc.content, why: '' };
}

// The payload JSON is the LAST non-empty line of the task text (title + body),
// except that fleet appends one trailing `Fleet-Task: <id>` line (optionally with
// the "(put this line as a git trailer on commits for this task)" note) after it
// when it creates a real task. That exact line — at most one — is skipped, and its
// id must equal the task being accepted; any other trailing line is a decline.
// The scan is never "first JSON-looking line in the text": only this one trailer.
function payloadFromTask(t, taskId) {
  const parts = [];
  for (const f of [t.title, t.body, t.description]) {
    if (typeof f === 'string' && f.trim()) parts.push(f);
  }
  if (!parts.length) return { ok: false, reason: 'the task carries no text (title/body are both empty)' };
  const lines = parts.join('\n').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return { ok: false, reason: 'the task text is empty' };
  // Skip fleet's auto-appended trailer, at most once: only the exact grammar
  // `Fleet-Task: <26-char uppercase alnum id>` with the optional parenthetical
  // note, and only when the id names the task being accepted.
  const trailer = /^Fleet-Task: ([A-Z0-9]{26})( \(put this line as a git trailer on commits for this task\))?$/.exec(lines[lines.length - 1].trim());
  if (trailer) {
    if (trailer[1] !== taskId) {
      return { ok: false, reason: `the Fleet-Task trailer names task ${trailer[1]}, not the task being accepted (${taskId}) — task id mismatch` };
    }
    lines.pop();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (!lines.length) return { ok: false, reason: 'the task text carries only the Fleet-Task trailer (no offload payload)' };
  }
  const last = lines[lines.length - 1];
  if (!last.trim().startsWith('{')) {
    return { ok: false, reason: 'the last line of the task text is not a JSON object (expected the offload payload)' };
  }
  const p = tryParse(last);
  if (!p) return { ok: false, reason: 'the last line of the task text is not parseable JSON' };
  if (Array.isArray(p)) return { ok: false, reason: 'the payload line is a JSON array, not an object' };
  return { ok: true, payload: p };
}

// --- payload validation --------------------------------------------------------

const NO_NOISE = /[\r\n\0]/;
function cleanToken(s) {
  return typeof s === 'string' && s.trim() && !NO_NOISE.test(s) ? s : null;
}

// Names of the local endpoints THIS host knows: the tracked registry's list plus the
// published local_engines rows. NAMES ONLY — the decline message never carries a URL.
function knownLocalEndpointNames() {
  const names = [];
  const seen = new Set();
  const push = (n) => {
    const s = String(n || '').trim();
    if (s && !seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); names.push(s); }
  };
  try { for (const n of localEndpoints()) push(n); } catch { /* registry unreadable */ }
  try {
    for (const row of modelPool.localEngines('').list || []) push(row && row.endpoint);
  } catch { /* pool unavailable: the tracked list still stands */ }
  return names;
}

// The local endpoint(s) of THIS host whose registry entry lists <model> under models
// or aliases (case-insensitive, exact match). Same sources, same order as the ctl's
// local_sandbox_endpoint_for_model: the published pool FIRST, then the tracked
// registry's endpoints table. Returns the DISTINCT names in that order.
function localEndpointsForModel(model) {
  const want = String(model || '').trim().toLowerCase();
  if (!want) return [];
  const found = [];
  const seen = new Set();
  const push = (n) => {
    const s = String(n || '').trim();
    if (s && !seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); found.push(s); }
  };
  try {
    const hit = modelPool.poolEndpoint(want, {});
    if (hit && hit.endpoint) push(hit.endpoint);
  } catch { /* feed/cache unavailable: the tracked registry still stands */ }
  let doc = null;
  try { doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'local-sandbox-endpoints.json'), 'utf8')); } catch { doc = null; }
  const eps = doc && doc.endpoints;
  if (eps && typeof eps === 'object') {
    for (const [name, rec] of Object.entries(eps)) {
      if (!rec || typeof rec !== 'object') continue;
      for (const key of ['models', 'aliases']) {
        const list = rec[key];
        if (Array.isArray(list) && list.some((x) => typeof x === 'string' && x.toLowerCase() === want)) { push(name); break; }
      }
    }
  }
  return found;
}

// Returns { ok, reason } or { ok: true, f: <normalized mapped fields> }.
// Schema and kind are already checked in main (the gate kind takes mainGate).
function validatePayload(p) {
  const branch = cleanToken(p.branch);
  if (!branch) return { ok: false, reason: 'payload has no usable branch (non-empty string required)' };
  const base = cleanToken(p.base);
  if (!base) return { ok: false, reason: 'payload has no usable base (non-empty string required)' };
  const brief = typeof p.brief === 'string' && p.brief ? p.brief : null;
  const briefRef = cleanToken(p.brief_ref);
  if (!brief && !briefRef) {
    return { ok: false, reason: 'payload carries no brief (brief is null and brief_ref is empty)' };
  }
  const timeouts = p.timeouts && typeof p.timeouts === 'object' && !Array.isArray(p.timeouts) ? p.timeouts : {};
  const f = {
    branch,
    base,
    // The caller's own fleet task this offload belongs to (26-char id when usable):
    // the digest-lock probe and the generated lane_busy error line read it. It is
    // never spliced into the rail argv (railArgs maps explicit fields only).
    task: cleanToken(p.task),
    baseSha: cleanToken(p.base_sha),
    runner: cleanToken(p.runner),
    model: cleanToken(p.model),
    effort: cleanToken(p.effort),
    size: cleanToken(p.size),
    wall: cleanToken(timeouts.wall),
    idle: cleanToken(timeouts.idle),
    hard: cleanToken(timeouts.hard),
    publishBranch: cleanToken(p.publish_branch),
    runId: cleanToken(p.run_id),
    endpoint: cleanToken(p.endpoint),
    localOnly: p.local_only === true,
    // The sending repo's origin url ('' when it has none; absent on old senders).
    // Only ever used to LOCATE a clone by name and to compare owner/name against
    // that clone's origin — never echoed, never cloned from.
    repo: typeof p.repo === 'string' && p.repo.trim() ? p.repo.trim() : null,
    brief,
    briefRef,
  };
  // run_id: real payloads always carry the round's run id (the ctl generates one when
  // none resolved). Without it the ctl cannot bind the receipt and will refuse the
  // pair there; the run itself is still well-formed, so this is NOT a decline.
  // Public-destination publish refusal (01MATMAXSK): a --publish-branch push
  // to a PUBLIC repo must never leave this host — dispatch-hetero's
  // publish_public_guard is the rail-side choke point, but the intake refuses
  // at the door too, before any clone/rail work, when the sender's own repo
  // owner/name is on PUBLIC_REPO_ALLOWLIST. The host alone is NOT the test:
  // private repos live on github.com too (cookys/hangar), and a trailing-dot
  // host (github.com.) must not dodge it — owner/name parsing ignores the
  // host. The result then comes back as a fleet bundle.
  // The url is never echoed (it may carry credentials); only the owner/name
  // is named. No repo url, or an unparseable one, = no judgment here; the
  // rail's guard still decides.
  if (f.publishBranch && f.repo) {
    const ownerName = repoOwnerName(f.repo);
    if (ownerName && PUBLIC_REPO_ALLOWLIST.has(`${ownerName.owner}/${ownerName.name}`)) {
      return { ok: false, reason: `publish_branch is refused: ${ownerName.owner}/${ownerName.name} is a public repo; drop publish_branch and the result comes back as a bundle` };
    }
  }
  // --- payload.endpoint: judged against THIS host's registry -------------------
  // Three outcomes:
  //   accept  — isLocalEndpointName(name, model) holds here: the NAME is relayed to
  //             the rail as --endpoint (the rail's own data-class checks still run
  //             against it; this relaying is never a bypass);
  //   remap   — the name is unknown here but local_only is set and the payload's
  //             model is served by exactly ONE local endpoint of this host: that
  //             endpoint is used instead, with a note on stderr;
  //   decline — anything else, with the known local endpoint NAMES on the task
  //             (names only, never URLs or credentials).
  // A CARRIED endpoint field that is not a usable token (a newline, whitespace only,
  // an array, a number, …) is a decline, never a silent "not carried": the ctl asked
  // for an endpoint, so dropping the field would dispatch the run somewhere its
  // caller did not name. The raw value is never echoed back (it may carry junk).
  if (p.endpoint !== null && p.endpoint !== undefined && p.endpoint !== '' && !cleanToken(p.endpoint)) {
    return { ok: false, reason: 'endpoint field is present but malformed (a non-empty single-line string is required)' };
  }
  if (f.endpoint) {
    if (!ENDPOINT_NAME_RE.test(f.endpoint)) {
      return { ok: false, reason: 'endpoint must be a name, not an address' };
    }
    if (!isLocalEndpointName(f.endpoint, f.model)) {
      if (f.localOnly && f.model) {
        const served = localEndpointsForModel(f.model);
        if (served.length === 1) {
          process.stderr.write(`offload-intake: note: endpoint ${f.endpoint} unknown here; model ${f.model} is served by local endpoint ${served[0]}; using it\n`);
          f.endpoint = served[0];
          // The remap is only as good as the row it came from: re-judge the
          // re-selected name with the SAME predicate — a stale pool row must
          // not become an endpoint this host does not actually serve.
          if (!isLocalEndpointName(f.endpoint, f.model)) {
            return { ok: false, reason: notLocalReason(f.endpoint) };
          }
        } else {
          return { ok: false, reason: notLocalReason(f.endpoint) };
        }
      } else {
        return { ok: false, reason: notLocalReason(f.endpoint) };
      }
    }
    // An endpoint name means something to the cc-shim runner and to the local rail
    // spelling (`--runner local --endpoint <name>` is how the dispatch program is
    // driven daily): both travel as given, any other runner is declined.
    if (!f.runner || f.runner === 'auto') f.runner = 'cc-shim';
    else if (f.runner !== 'cc-shim' && f.runner !== 'local') {
      return { ok: false, reason: 'endpoint requires runner cc-shim or local' };
    }
  } else if (f.model && (!f.runner || f.runner === 'auto' || f.runner === 'cc-shim' || f.runner === 'local')) {
    // No endpoint carried: a local model this host serves through exactly ONE
    // local endpoint (the host's own engine registry, the only source of "is
    // local") gets that endpoint inferred, so the rail judges the real local
    // endpoint instead of the runner name. Anything else travels untouched.
    const served = localEndpointsForModel(f.model);
    if (served.length === 1 && isLocalEndpointName(served[0], f.model)) {
      process.stderr.write(`offload-intake: note: no endpoint carried; model ${f.model} is served by local endpoint ${served[0]}; using it\n`);
      f.endpoint = served[0];
      if (!f.runner || f.runner === 'auto') f.runner = 'cc-shim';
    }
  }
  return { ok: true, f };
}

function notLocalReason(endpoint) {
  return `endpoint ${endpoint} is not a local endpoint on this host (known local endpoints: ${knownLocalEndpointNames().join(', ')})`;
}

// --- repo binding (never clone) -------------------------------------------------

function resolveRepoRoot() {
  if (REPO_ROOT_SEAM) {
    if (!fs.existsSync(REPO_ROOT_SEAM) || !fs.statSync(REPO_ROOT_SEAM).isDirectory()) {
      return { ok: false, reason: `OFFLOAD_INTAKE_REPO_ROOT is set to a missing or non-directory path` };
    }
    return { ok: true, root: REPO_ROOT_SEAM };
  }
  const r = git(process.cwd(), ['rev-parse', '--show-toplevel'], 10000);
  if (r.rc !== 0) {
    return { ok: false, reason: `not inside a git repository (the intake runs in this host's clone of the payload's repo; ${firstLine(r.err) || 'git rev-parse failed'}); the adapter never clones` };
  }
  const root = r.out.trim().split('\n')[0];
  return root ? { ok: true, root } : { ok: false, reason: 'git reported no repository root' };
}

function repoHasCommit(root, sha) {
  return git(root, ['cat-file', '-e', `${sha}^{commit}`], 15000).rc === 0;
}

function repoHasRef(root, ref) {
  return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], 15000).rc === 0;
}

// The sender posts the ticket and pushes the base seconds later, so an object that is
// not here YET is usually a push that has not landed, not a wrong repo. Fetch, and
// while this clone could still receive the object, wait and fetch again — at most
// FETCH_ATTEMPTS fetches, a failed fetch counting as one attempt and retried the same
// way. Waiting only pays on a clone whose origin IS the payload's repo: a clone of a
// DIFFERENT repo never gains the object, so it keeps the single fetch it always had
// instead of wasting a minute on it. A payload with no repo gives nothing to compare
// against, so it waits too.
const FETCH_ATTEMPTS = 4;

// probe: { desc, has: () => boolean, repo: string|null }.
// Returns { ok: true }, or { ok: false, kind, attempts, lastRc?, lastErr? } where kind
// is 'no-origin' | 'not-on-origin' | 'fetch-failed'.
function fetchUntilPresent(root, probe) {
  if (probe.has()) return { ok: true };
  const origin = git(root, ['remote', 'get-url', 'origin'], 10000);
  const originUrl = origin.rc === 0 ? String(origin.out || '').trim() : '';
  if (!originUrl) return { ok: false, kind: 'no-origin', attempts: 0 };
  const waits = !probe.repo || sameRepoByOwnerName(originUrl, probe.repo);
  const attempts = waits ? FETCH_ATTEMPTS : 1;
  const waitMs = waits ? fetchRetryMs() : 0;
  let last = null;
  for (let i = 1; i <= attempts; i += 1) {
    last = git(root, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin'], 300000);
    if (last.rc !== 0) {
      process.stderr.write(`offload-intake: warn: git fetch origin failed (rc=${last.rc}): ${redactCredentials(firstLine(last.err))}\n`);
    }
    if (probe.has()) return { ok: true };
    if (i < attempts) sleepMs(waitMs);
  }
  return last.rc === 0
    ? { ok: false, kind: 'not-on-origin', attempts }
    : { ok: false, kind: 'fetch-failed', attempts, lastRc: last.rc, lastErr: redactCredentials(firstLine(last.err)) };
}

// The three ways an object stays absent, each saying what the adapter can and cannot
// conclude. Every variant ends with the sentence the rest of the fleet compares
// against, so a more useful reason never breaks a downstream match on it.
function absentReason(desc, res, where) {
  const tail = ` — the payload's repo is not a known clone on this host (the adapter never clones)`;
  if (res.kind === 'fetch-failed') {
    return `git fetch origin failed (rc=${res.lastRc}): ${res.lastErr}; cannot tell whether ${desc} was pushed${tail}`;
  }
  if (res.kind === 'not-on-origin') {
    return `${desc} is not on origin (fetched ${res.attempts} times): the sender has not pushed it yet, or the payload names another repo${tail}`;
  }
  return `${desc} is not present in the local clone${where}${tail}`;
}

// Fetch-until-present against the payload's base (base_sha, else the base ref).
function checkRepoKnown(root, f) {
  const probe = f.baseSha
    ? { desc: `payload base_sha ${f.baseSha}`, has: () => repoHasCommit(root, f.baseSha) }
    : { desc: `payload base ${f.base}`, has: () => repoHasRef(root, f.base) };
  const res = fetchUntilPresent(root, { desc: probe.desc, has: probe.has, repo: f.repo || null });
  if (!res.ok) return { ok: false, reason: absentReason(probe.desc, res, '') };
  if (f.baseSha) fetchForBaseName(root, f.base);
  return { ok: true };
}

// The rail is handed the base NAME. A clone can hold base_sha (it sits on another
// branch) without ever having fetched that name: fetch once. Whatever the outcome,
// the run goes on and the rail judges the name — this adds no decline.
function fetchForBaseName(root, base) {
  if (!base || repoHasRef(root, base)) return;
  const got = git(root, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin'], 300000);
  if (got.rc !== 0) {
    process.stderr.write(`offload-intake: warn: git fetch origin failed (rc=${got.rc}): ${redactCredentials(firstLine(got.err))}\n`);
  }
}

// --- payload.repo candidate-clone fallback (dispatch kind only) ------------------
// When the cwd clone cannot resolve the base and the payload names its repo, look
// for a same-named directory under the clone roots and adopt it ONLY when its
// origin names the same owner/repo. The adapter still never clones.

// The repo name: last path segment, one trailing .git stripped. A path segment
// that is "." or ".." anywhere in the url, or a name outside [A-Za-z0-9._-]
// (or "." / ".."), is not a safe directory name and never selects a directory.
function repoNameFromUrl(url) {
  const raw = String(url || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (!raw) return { ok: false, name: '' };
  const pathPart = urlPathPart(raw);
  const segments = pathPart.split('/').filter(Boolean);
  if (segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, name: (segments[segments.length - 1] || '').replace(/\.git$/, '') };
  }
  const name = (segments[segments.length - 1] || '').replace(/\.git$/, '');
  if (!name || name === '.' || name === '..' || !/^[A-Za-z0-9._-]+$/.test(name)) {
    return { ok: false, name };
  }
  return { ok: true, name };
}

// The path after scheme://authority/ or scp-style host:, else the whole string.
function urlPathPart(u) {
  if (u.includes('://')) {
    const rest = u.slice(u.indexOf('://') + 3);
    const slash = rest.indexOf('/');
    return slash >= 0 ? rest.slice(slash + 1) : '';
  }
  const colon = u.indexOf(':');
  const slash = u.indexOf('/');
  if (colon >= 0 && (slash < 0 || colon < slash)) return u.slice(colon + 1);
  return u;
}

// owner/name (lowercased) of a remote url, or null when it has no owner segment.
function repoOwnerName(url) {
  const segments = urlPathPart(String(url || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '')).split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const name = segments[segments.length - 1].replace(/\.git$/, '');
  const owner = segments[segments.length - 2];
  if (!owner || !name || name === '.' || name === '..') return null;
  return { owner: owner.toLowerCase(), name: name.toLowerCase() };
}

function sameRepoByOwnerName(a, b) {
  const x = repoOwnerName(a);
  const y = repoOwnerName(b);
  return !!(x && y && x.owner === y.owner && x.name === y.name);
}

function cloneRoots() {
  const raw = process.env.OFFLOAD_INTAKE_CLONE_ROOTS;
  if (raw !== undefined && raw !== '') {
    // Normalize each root with path.resolve (trailing slashes, `./`, relative
    // roots against the cwd): a candidate is joined under the root and compared
    // via path.dirname, so both sides must come out of the SAME normalization —
    // a raw relative root like `./clones` would never equal the dirname of a
    // path.join-normalized candidate, and every candidate under it was skipped.
    return raw.split(':').map((s) => s.trim().replace(/\/+$/, '') || '/').filter(Boolean).map((s) => path.resolve(s));
  }
  return [path.resolve(path.join(os.homedir(), 'projects'))];
}

function candidateClones(repoUrl) {
  const parsed = repoNameFromUrl(repoUrl);
  if (!parsed.ok) {
    return { ok: false, reason: `payload.repo repo name '${parsed.name || '<unparseable>' }' is not a safe clone directory name (searched repo name: '${parsed.name || '<none>'}') — the payload's repo is not a known clone on this host (the adapter never clones)` };
  }
  const name = parsed.name;
  const candidates = [];
  for (const root of cloneRoots()) {
    const candidate = path.join(root, name);
    // Both sides through the same normalization (path.resolve) before comparing:
    // belt and braces that name is a single segment under THIS root.
    if (path.dirname(candidate) !== path.resolve(root)) continue;
    let stat = null;
    try { stat = fs.statSync(candidate); } catch { continue; }
    if (!stat.isDirectory()) continue;
    const origin = git(candidate, ['remote', 'get-url', 'origin'], 10000);
    if (origin.rc !== 0 || !origin.out.trim()) continue;
    if (sameRepoByOwnerName(origin.out.trim(), repoUrl)) candidates.push(candidate);
  }
  if (!candidates.length) {
    return { ok: false, reason: `searched repo name '${name}' under clone roots (${cloneRoots().join(':')}) — no clone with a matching origin; the payload's repo is not a known clone on this host (the adapter never clones)` };
  }
  return { ok: true, candidates };
}

// Try each same-origin candidate in order; a candidate that cannot resolve
// the base does not end the search — only exhausting all of them declines.
function adoptCandidateClone(repoUrl, f) {
  const found = candidateClones(repoUrl);
  if (!found.ok) return found;
  let last = null;
  for (const candidate of found.candidates) {
    const known = checkRepoKnown(candidate, f);
    if (known.ok) return { ok: true, root: candidate };
    last = { candidate, reason: known.reason };
  }
  return { ok: false, reason: `${last.reason} (searched repo name '${repoNameFromUrl(repoUrl).name}' and adopted candidate ${last.candidate})` };
}

// cwd clone first, exactly as before; only when it cannot resolve the base and
// the payload names its repo do we try the candidate-clone fallback.
function resolveDispatchRepo(f) {
  const cwd = resolveRepoRoot();
  if (cwd.ok) {
    const known = checkRepoKnown(cwd.root, f);
    if (known.ok) return { ok: true, root: cwd.root };
    if (!f.repo) return { ok: false, reason: known.reason };
    return adoptCandidateClone(f.repo, f);
  }
  if (!f.repo || REPO_ROOT_SEAM) return cwd;
  return adoptCandidateClone(f.repo, f);
}

// --- rail flags (known fields only; unknown payload fields are ignored) ----------

function railArgs(f, promptFile) {
  const a = ['--branch', f.branch, '--base', f.base, '--prompt-file', promptFile];
  if (f.runner) a.push('--runner', f.runner);
  if (f.model) a.push('--model', f.model);
  if (f.endpoint) a.push('--endpoint', f.endpoint);
  if (f.effort) a.push('--effort', f.effort);
  if (f.size) a.push('--size', f.size);
  if (f.wall) a.push('--timeout', f.wall);
  if (f.idle) a.push('--idle-timeout', f.idle);
  if (f.hard) a.push('--hard-timeout', f.hard);
  if (f.publishBranch) a.push('--publish-branch', f.publishBranch);
  if (f.runId) a.push('--run-id', f.runId);
  return a;
}

// --- the sender-held digest lock (AUTOPILOT_REFILL_CHILD for the dispatch child) ---
//
// The ctl that sent this payload is dispatching the SAME ticket: its own rail holds
// the per-ticket `digest:<task>` fleet lock for the whole run (Fleet-Task
// 01MA3KT48NYV9H48F120K2QM96). A build-host child that re-acquires the name answers
// lane_busy (exit 75) against the very host that sent the work. The probe below is
// the one deliberate exception to "the child env is inherited verbatim": when the
// ACTIVE `digest:<task>` holder equals the sender's courier, the dispatch child alone
// runs with AUTOPILOT_REFILL_CHILD=1 (the existing "my wrapper holds the lock" marker
// the rail's own lock gate already honors). EVERY other case first SCRUBS the
// inherited marker from the child env — no lock row (the acquire is the normal path),
// a failed or unreadable `fleet lock list` answer (the same degrade the rail's lock
// gate uses), a holder that is someone else (the refusal is wanted), or a payload
// without a usable 26-char task id (nothing to compare) all leave the child env with
// NO AUTOPILOT_REFILL_CHILD (an inherited value cannot leak across
// run_ids/dispatches). Apart from that marker and AUTOPILOT_FLEET_TASK (the payload's own
// ticket, set where the rail is started) the child env is inherited verbatim.

// The courier segment of a fleet address: `namespace/courier/member` (the two-segment
// `courier/member` form too) — the courier is the host identity a fleet lock holder
// carries. The task document also tolerates an object carrying the courier directly
// or an address under address/requester/member.
function courierOfAddress(v) {
  if (typeof v === 'string' && v.trim()) {
    const segs = v.trim().split('/').filter((s) => s);
    return segs.length >= 2 ? segs[segs.length - 2] : null;
  }
  if (v && typeof v === 'object') {
    if (typeof v.courier === 'string' && v.courier.trim()) return v.courier.trim();
    for (const k of ['address', 'requester', 'member']) {
      if (typeof v[k] === 'string' && v[k].includes('/')) {
        const c = courierOfAddress(v[k]);
        if (c) return c;
      }
    }
  }
  return null;
}

// The sending host's courier: the offload task document's requester address (the
// real document carries `requester`; `requester_addr` is tolerated as a fallback).
function senderCourier(t) {
  if (!t || typeof t !== 'object') return null;
  for (const k of ['requester', 'requester_addr']) {
    if (t[k] !== undefined && t[k] !== null) {
      const c = courierOfAddress(t[k]);
      if (c) return c;
    }
  }
  return null;
}

// The ACTIVE `digest:<ticket>` row of a `fleet lock list --json` answer, parsed with
// the same tolerant scan the rail's own lane_busy path uses (an array, a single
// object, or one JSON object per line). Returns the row, or null when the answer is
// readable but names no such row — an unreadable answer never throws, it just
// declines the marker like any other "cannot tell" case.
function digestLockRow(listStdout, ticket) {
  const want = `digest:${ticket}`;
  const rows = [];
  const push = (o) => { if (Array.isArray(o)) rows.push(...o); else if (o) rows.push(o); };
  push(tryParse(listStdout));
  if (!rows.length) {
    for (const line of String(listStdout || '').split('\n')) {
      if (!line.trim()) continue;
      push(tryParse(line));
    }
  }
  return rows.find((o) => o && o.name === want && (!o.state || o.state === 'ACTIVE')) || null;
}

// The decision: did the SENDING host take the per-ticket digest lock this payload
// belongs to? Only a real 26-char task id and a readable lock row naming that id with
// the sender's courier as holder count — never guess, never probe twice.
function senderHoldsDigestLock(t, p) {
  const taskId = typeof p.task === 'string' ? p.task.trim() : '';
  if (!/^[A-Z0-9]{26}$/.test(taskId)) return false;
  const sender = senderCourier(t);
  if (!sender) return false;
  const lr = fleet(['lock', 'list', '--json'], 30000);
  if (lr.error || lr.rc !== 0) return false;
  const row = digestLockRow(lr.out, taskId);
  if (!row || typeof row.holder !== 'string' || !row.holder.trim()) return false;
  return row.holder.trim() === sender;
}

// --- result → receipt pair -------------------------------------------------------

function terminalLine(result, payloadRunId) {
  const rid = cleanToken(result.run_id) || cleanToken(payloadRunId) || '-';
  const status = cleanToken(result.status) || 'failure';
  const sha =
    status === 'committed' && cleanToken(result.commit) ? cleanToken(result.commit) : '-';
  const log = cleanToken(result.agent_log) || '-';
  return `[dispatch:${ROLE}] ${rid} ${status} sha=${sha} log=${log}`;
}

function syntheticResult(f, railRc, stdoutTail) {
  // The rail emitted no parseable result JSON (hard crash). Publish a failure
  // document with the frozen-contract field set so the artifact channel stays
  // complete; the ctl's shape validation decides how far this gets.
  return {
    status: 'failure',
    runner: f.runner || 'unknown',
    model: f.model || 'unknown',
    branch: f.branch,
    base: f.base,
    commit: null,
    files_changed: 0,
    insertions: 0,
    deletions: 0,
    worktree: null,
    agent_log: null,
    error: `offload-intake: rail exited rc=${railRc} without a parseable result JSON (last stdout: ${JSON.stringify(String(stdoutTail || '').slice(-200))})`,
    dispatcher_called: true,
    model_calls: 0,
    mutation_attempts: 0,
    gate_attempts: 0,
    resources_created: 0,
    zero_diff_receipt_digest: null,
    skill_mode_effective: 'none',
    skills_injected: [],
    run_id: f.runId || null,
    duplex: null,
    usage: null,
    num_turns: null,
    retention_lease: null,
  };
}

// The adapter's own part of the task ends when the answer is on it: report the task back to its
// requester (assignee close = result_reported, never done). Without this every offload child stayed
// `running` for good, whatever the outcome. ALWAYS THE LAST WRITE: a ctl that reads the closed task
// takes it as final and stops looking, so all it needs has to be there already. A refused close is a
// warning and changes neither the relay nor its exit code.
function reportTaskBack(taskId, note) {
  const r = fleet(['task', 'close', taskId, '--note', note], 60000);
  if (r.error || r.rc !== 0) {
    process.stderr.write(`offload-intake: warn: fleet task close failed (rc=${r.error ? 'spawn' : r.rc}): ${firstLine(r.err || r.out)}; the task stays open\n`);
  }
}

function failPostRail(taskId, why) {
  FAILED = true;
  POST_RAIL_ERROR = why;
  process.stderr.write(`offload-intake: error: ${why}\n`);
}
let POST_RAIL_ERROR = '';

// The run ended but its answer is not (all) on the task: say why, hand the task in, exit 1. The ctl
// then refuses with this reason at once instead of waiting out its whole bound.
function handInFailure(taskId) {
  post(taskId, `offload-intake error: ${POST_RAIL_ERROR}`);
  reportTaskBack(taskId, `offload-intake: 交回失敗：${POST_RAIL_ERROR}`);
  cleanup();
  process.exit(1);
}

// normalizeNonCommittedResult — bring a NON-committed rail result to the frozen
// contract shape before upload (a committed result is shipped untouched). The rail's
// precondition failures (die_precondition) emit `branch` as the requested-branch
// STRING, but the ctl's validator requires branch/commit null on every non-committed
// result — an un-normalized document would come back as offload_result_invalid
// (bad:branch_not_null) and the remote reason would be masked a second time.
//   branch, commit -> null (a non-committed result never carries either)
//   runner, model  -> the rail's value when a non-empty string, else the payload's,
//                     else "unknown"
//   kept_result    -> only when the rail DID leave a commit (verify_failed and the like):
//                     { commit, branch, host, worktree, repo } — which commit, and where on
//                     this host it stays. commit/branch themselves stay null, so a ctl of
//                     either age still reads "not committed" and can neither fetch nor merge
//                     it; an older ctl ignores the extra field. The candidate bundle is NOT
//                     shipped for it: unverified objects would have to live somewhere in the
//                     ctl's repo, and the sha plus the host path already recover the work.
//   base           -> the rail's value when a string, else the payload's base
//   files_changed / insertions / deletions -> the rail's number, else 0
//   run_id         -> the rail's value when a non-empty string, else the payload's
//                     run_id, else null. The ctl's validator refuses every pair whose
//                     artifact carries no run id at all (bad:run_id_missing), so a
//                     non-committed result the rail stripped of its run_id (the
//                     lane_busy early refusals carry none) is re-bound to the
//                     payload's round here. An existing value is kept untouched.
//   error          -> kept VERBATIM when the rail gave one (never rewritten or
//                     truncated; an object/array is stringified to its JSON form,
//                     first 300 characters — String() would be "[object Object]");
//                     a MISSING, empty, or whitespace-only error on a non-committed
//                     result reads as a generated one-line human reason
//                     (nonCommittedErrorLine) instead — the ctl's validator passes
//                     the error to its stderr print, and null/'' would surface as
//                     （遠端沒有給原因）, masking the real reason a second time
function normalizeNonCommittedResult(doc, f) {
  const out = { ...doc };
  out.branch = null;
  out.commit = null;
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v : null);
  if (typeof doc.commit === 'string' && /^[0-9a-f]{40,64}$/.test(doc.commit)) {
    out.kept_result = {
      commit: doc.commit,
      branch: nonEmpty(doc.branch) || nonEmpty(f.branch),
      host: os.hostname(),
      worktree: nonEmpty(doc.worktree),
      repo: nonEmpty(f.repoRoot),
    };
  }
  out.runner = nonEmpty(doc.runner) || nonEmpty(f.runner) || 'unknown';
  out.model = nonEmpty(doc.model) || nonEmpty(f.model) || 'unknown';
  out.base = typeof doc.base === 'string' ? doc.base : f.base;
  for (const k of ['files_changed', 'insertions', 'deletions']) {
    if (typeof doc[k] !== 'number') out[k] = 0;
  }
  out.run_id = nonEmpty(doc.run_id) || nonEmpty(f.runId) || null;
  if (doc.error === undefined || doc.error === null || (typeof doc.error === 'string' && !doc.error.trim())) {
    out.error = nonCommittedErrorLine(doc, f);
  } else if (doc.error !== null && typeof doc.error === 'object') out.error = JSON.stringify(doc.error).slice(0, 300);
  else if (typeof doc.error !== 'string') out.error = String(doc.error);
  return out;
}

// One human-readable line for a NON-committed result that carries no error of its own.
// A lane_busy held by a digest lock MUST name the lock and its holder (digest_holder):
// the ctl prints this line as the remote reason, and a bare "lane_busy" would leave
// the sending host unable to see who holds the ticket. A lane_busy from a LOCAL file
// lock (no digest_holder, only holder_pid) must NOT claim a digest lock — it names the
// local dispatch still running and the pid. Everything is flattened to ONE line — the
// ctl's stderr print reads the first line only — and each interpolated value is
// bounded, so a hostile rail answer cannot smuggle in an unbounded or multi-line field.
function nonCommittedErrorLine(doc, f) {
  const clean = (v) => String(v == null ? '' : v).replace(/[\r\n\0\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (doc.status === 'lane_busy') {
    const holder = clean(doc.digest_holder);
    const pid = clean(doc.holder_pid);
    if (!holder && pid) return `lane_busy: 本機已有同單派工在跑 (pid ${pid})`;
    const ticket = clean(doc.task) || clean(f.task);
    const lock = ticket ? `digest:${ticket}` : 'digest lock';
    const extra = [];
    if (clean(doc.holder_run_id)) extra.push(`holder run ${clean(doc.holder_run_id)}`);
    if (clean(doc.holder_pid)) extra.push(`pid ${clean(doc.holder_pid)}`);
    return `lane_busy: ${lock} is already held${holder ? ` by ${holder}` : ''} — the ticket is already being dispatched on the host holding the lock${extra.length ? ` (${extra.join(', ')})` : ''}`;
  }
  return `the remote rail reported status ${clean(doc.status) || 'unknown'} without an error field`;
}

// The rail's verify_verdict as one line; an older rail sends none, so its two "tests did not run"
// statuses are worded from the error. '' when there is nothing to say.
function verifySentence(doc) {
  let v = doc.verify_verdict;
  if (!v && (doc.status === 'verify_env_error' || doc.status === 'no_matching_test')) {
    v = { cause: doc.status === 'verify_env_error' ? 'not_run' : 'no_matching_test', text: `沒驗到：${String(doc.error || doc.status).split('\n')[0].split(';')[0]}` };
  }
  if (!v || typeof v.text !== 'string' || !v.text.trim()) return '';
  const text = v.text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
  return v.cause === 'not_run' ? `${text}，要人補跑` : text;
}

// --- ctl gate kind (hetero_ctl_gate) ----------------------------------------------
// The ctl never runs its tip-verify / suite gates locally: it ships repo, commit and
// the command array and reads the `[ctl-gate] rc=<n>` comment back on the task. The
// payload carries no ctl-local worktree path — the run happens in a throwaway
// worktree of THIS host's own clone, checked out at payload.commit. With
// bundle_ref (the current shape), the ctl's tip arrives as a git bundle artifact:
// `fleet fetch` it, `git bundle verify` it, fetch it into the throwaway ref
// refs/offload/<commit> and confirm the sha matches before the worktree add; the
// temp ref is deleted afterwards, only that exact full ref name. Legacy payloads
// without bundle_ref keep the fetch-once origin probe.

function validateGatePayload(p) {
  const commit = cleanToken(p.commit);
  if (!commit) return { ok: false, reason: 'payload has no usable commit (non-empty string required)' };
  // A named commit (HEAD, a branch, a tag, a short prefix) resolves in ANY local
  // clone to that clone's OWN state: `cat-file -e HEAD^{commit}` passes in every
  // repo, and the gate would then run payload.commands on the build host's HEAD
  // instead of the ctl's tip. Only a full 40- or 64-hex object id is accepted —
  // checked HERE, before the known-clone probe and the worktree add.
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(commit)) {
    return { ok: false, reason: `payload commit ${JSON.stringify(commit)} is not a 40- or 64-hex object id (a named ref would resolve against this host's own clone, not the ctl's tip — only a full object id is accepted)` };
  }
  if (typeof p.repo !== 'string') {
    return { ok: false, reason: 'payload has no repo field (string required; empty when the ctl repo has no origin)' };
  }
  if (!Array.isArray(p.commands)) {
    return { ok: false, reason: 'payload.commands is not an array' };
  }
  const commands = [];
  for (const c of p.commands) {
    const t = cleanToken(c);
    if (!t) return { ok: false, reason: 'payload.commands contains a non-usable entry (non-empty single-line string required)' };
    commands.push(t);
  }
  if (!commands.length) {
    return { ok: false, reason: 'payload.commands is empty (a gate with no commands passes nothing)' };
  }
  return { ok: true, f: { commit, repo: p.repo, commands, runId: cleanToken(p.run_id), bundleRef: cleanToken(p.bundle_ref) || null } };
}

// The same fetch-until-present rule as the dispatch kind, probing the gate commit
// instead of the base: present → ok; absent → fetch, and wait while this clone's
// origin is the payload's repo (a different repo never gains the commit and fetches
// once); still absent → which of the three kinds it was, with the payload's repo
// named (the adapter never clones).
function checkGateRepoKnown(root, f) {
  const probe = { desc: `payload commit ${f.commit}`, has: () => repoHasCommit(root, f.commit) };
  const res = fetchUntilPresent(root, { desc: probe.desc, has: probe.has, repo: f.repo || null });
  if (res.ok) return { ok: true };
  const where = f.repo ? ` (${f.repo})` : '';
  return { ok: false, reason: absentReason(probe.desc, res, where) };
}

// Bundle import for a gate payload that carries bundle_ref: `fleet fetch` the
// bundle into the scratch dir, `git bundle verify` it, then fetch it into a
// throwaway ref refs/offload/<commit> and confirm that ref resolves to exactly
// payload.commit. Returns { ok, tempRef } (tempRef names the ref this call made,
// so mainGate can delete exactly that one ref) or { ok: false, reason } — the
// caller declines with the reason, and no gate command runs. The temp ref is
// deleted by the caller on every path after a successful import, including the
// error paths, and only that exact full ref name is ever deleted.
function importGateBundle(root, f, scratch) {
  const tempRef = `refs/offload/${f.commit}`;
  const bundlePath = path.join(scratch, 'gate.bundle');
  const fr = fleet(['fetch', f.bundleRef, bundlePath], 120000);
  if (fr.rc !== 0 || !fs.existsSync(bundlePath) || fs.statSync(bundlePath).size === 0) {
    return { ok: false, reason: `gate bundle ${f.bundleRef} is unreadable (fleet fetch rc=${fr.rc}) — the ctl's tip must arrive as a bundle artifact, never via a push` };
  }
  const verify = git(root, ['bundle', 'verify', bundlePath], 60000);
  // A range bundle (positive tip, negative prerequisite) needs its prerequisite
  // present locally to verify; a clone that lacks it can still fetch the bundle
  // and then probe the commit — the fetch below is the real check. Only a
  // bundle that is not a bundle at all (verify rc with no prerequisite hint)
  // is declined here; a prerequisite miss is retried after the fetch.
  const lacksPrereq = /lacks these prerequisite commits/i.test(verify.out + verify.err);
  if (verify.rc !== 0 && !lacksPrereq) {
    return { ok: false, reason: `gate bundle ${f.bundleRef} failed git bundle verify (rc=${verify.rc}): ${firstLine(verify.err || verify.out)}` };
  }
  const fr2 = git(root, ['fetch', '--no-tags', '--no-recurse-submodules', bundlePath, `${f.commit}:${tempRef}`], 300000, ['protocol.file.allow=always']);
  if (fr2.rc !== 0) {
    // A range bundle needs its prerequisite present locally; one `git fetch
    // origin` on a stale clone of the SAME repo may bring it in. Retry once.
    if (git(root, ['remote', 'get-url', 'origin'], 10000).rc === 0) {
      git(root, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin'], 300000);
      const retry = git(root, ['fetch', '--no-tags', '--no-recurse-submodules', bundlePath, `${f.commit}:${tempRef}`], 300000, ['protocol.file.allow=always']);
      if (retry.rc === 0) {
        // fall through to the sha check below
      } else {
        return { ok: false, reason: `gate bundle ${f.bundleRef} could not be fetched into ${tempRef} (rc=${retry.rc}): ${firstLine(retry.err || retry.out)}` };
      }
    } else {
      return { ok: false, reason: `gate bundle ${f.bundleRef} could not be fetched into ${tempRef} (rc=${fr2.rc}): ${firstLine(fr2.err || fr2.out)}` };
    }
  }
  const landed = git(root, ['rev-parse', '--verify', '--quiet', `${tempRef}^{commit}`], 15000).out.trim();
  if (landed !== f.commit) {
    // The fetch landed but the sha differs (or nothing landed): delete the temp
    // ref this call created before declining, so no stray ref survives.
    deleteGateTempRef(root, tempRef);
    return { ok: false, reason: `gate bundle ${f.bundleRef} landed at ${landed || '<unresolved>'} in ${tempRef}, not the payload commit ${f.commit} — refusing to run the gate on a different tip` };
  }
  if (verify.rc !== 0) {
    // The fetch imported the objects but the pre-fetch verify still failed:
    // re-verify now that the prerequisite may be present; a still-bad bundle
    // is declined and its temp ref removed.
    const reverify = git(root, ['bundle', 'verify', bundlePath], 60000);
    if (reverify.rc !== 0) {
      deleteGateTempRef(root, tempRef);
      return { ok: false, reason: `gate bundle ${f.bundleRef} failed git bundle verify (rc=${reverify.rc}): ${firstLine(reverify.err || reverify.out)}` };
    }
  }
  return { ok: true, tempRef };
}

function deleteGateTempRef(root, tempRef) {
  if (!tempRef) return;
  // Delete only the exact full ref name this import created — never a prefix,
  // never a pattern, never a glob.
  git(root, ['update-ref', '-d', tempRef], 15000);
}

// The ctl's default VERIFY_TIMEOUT is 1800 s per command; the seam overrides in
// seconds for tests and unusual hosts.
function gateCmdTimeoutSec() {
  const raw = process.env.OFFLOAD_INTAKE_GATE_TIMEOUT;
  if (raw !== undefined && raw !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 86400) return n;
    process.stderr.write(`offload-intake: warn: OFFLOAD_INTAKE_GATE_TIMEOUT=${raw} is not a 1..86400 integer; using the 1800 s default\n`);
  }
  return 1800;
}

function gateEnv() {
  // The gate's tests must reach their own stubs, never an endpoint this process
  // happened to carry (same scrub as the local tip-verify run).
  const env = { ...process.env };
  delete env.AUTOPILOT_SESSION_ID;
  for (const k of Object.keys(env)) if (k.startsWith('AUTOPILOT_ENDPOINT_')) delete env[k];
  return env;
}

// payload.commands run IN ORDER in the gate worktree; the first non-zero rc stops
// the run and IS the verdict. ONLY the payload's command array is executed — no
// other payload field is spliced into a command — and each line runs under the same
// setsid/timeout group-kill construction the local tip-verify uses.
// A command whose test run never started (nested bwrap refused) is reported as notRun: a
// non-zero rc stands, and an rc 0 that came through a pipe does not count as a pass.
function runGateCommands(wt, f) {
  const sec = gateCmdTimeoutSec();
  let notRun = '';
  for (let i = 0; i < f.commands.length; i++) {
    const cmd = f.commands[i];
    process.stderr.write(`offload-intake: gate command ${i + 1}/${f.commands.length}: ${cmd}\n`);
    let r;
    try {
      r = run('setsid', ['timeout', '--kill-after=5', String(sec), 'bash', '-c', cmd], {
        cwd: wt,
        env: gateEnv(),
        timeoutMs: (sec + 20) * 1000, // backstop only: `timeout` owns the deadline
        killSignal: 'SIGKILL',
      });
    } catch (e) {
      process.stderr.write(`offload-intake: gate command ${i + 1} failed to start: ${String((e && e.message) ? e.message : e)}\n`);
      return { rc: 1, index: i };
    }
    let rc;
    if (r.error && r.error.code === 'ETIMEDOUT') rc = 124;
    else if (r.error && r.error.code === 'ENOENT') rc = 127;
    else if (r.error) rc = 1;
    else rc = r.rc;
    const said = `${r.out || ''}\n${r.err || ''}`;
    const seen = r.error ? '' : notRunLine(said) || (rc === 0 ? partialNotRun(said, cmd) : missingProgramLine(said, rc, true));
    notRun = rc !== 0 ? seen : notRun || seen;
    if (rc !== 0) {
      const tail = String(r.out || '').split('\n').map((x) => x.trimEnd()).filter(Boolean).slice(-5).join(' | ');
      process.stderr.write(`offload-intake: gate command ${i + 1} rc=${rc}${tail ? ` (tail: ${tail})` : ''}\n`);
      return { rc, index: i, notRun };
    }
  }
  // 125: nothing failed and something never ran. An older ctl reads it as a failed gate.
  return notRun ? { rc: 125, index: -1, notRun } : { rc: 0, index: -1 };
}

// Ship a committed candidate as a fleet bundle: bundle the commit (from the
// payload's base_sha when it resolves as an ancestor, else the whole history),
// upload it, and return { bundle: {ref, commit, base} } — the ctl verifies the
// sha against the receipt and fetches refs/remotes/origin/<branch> from it, so
// the executor never needs --publish-branch to push the branch to origin.
function shipCandidateBundle(root, f, commit, scratch) {
  if (!repoHasCommit(root, commit)) {
    return { ok: false, reason: `candidate commit ${commit} is not present in this host's clone — the bundle cannot be created from a commit that is not here` };
  }
  const bundlePath = path.join(scratch, 'candidate.bundle');
  let base = null;
  if (f.baseSha && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(f.baseSha) && repoHasCommit(root, f.baseSha)
      && git(root, ['merge-base', '--is-ancestor', f.baseSha, commit], 15000).rc === 0 && f.baseSha !== commit) {
    base = f.baseSha;
  }
  // git bundle create needs a NAMED ref as the positive ref — a bare sha fails
  // with "Refusing to create empty bundle" even when the range is non-empty.
  // Point a throwaway ref at the commit, bundle from it, then delete exactly it.
  const tipRef = `refs/offload-bundle/${commit}`;
  const refOk = git(root, ['update-ref', tipRef, commit], 15000).rc === 0;
  const args = ['bundle', 'create', bundlePath, tipRef];
  if (base) args.push(`^${base}`);
  const cr = refOk ? git(root, args, 60000) : { rc: 1, out: '', err: 'update-ref failed' };
  git(root, ['update-ref', '-d', tipRef], 15000);
  if (cr.rc !== 0 || !fs.existsSync(bundlePath) || fs.statSync(bundlePath).size === 0) {
    return { ok: false, reason: `candidate bundle for ${commit} could not be created (git bundle create rc=${cr.rc}): ${firstLine(cr.err || cr.out)}` };
  }
  const up = fleet(['upload', bundlePath, '--summary', `offload-intake candidate bundle ${commit}`], 300000);
  const ref = firstLine(up.out);
  if (up.rc !== 0 || !/^[0-9a-f]{64}$/.test(ref)) {
    return { ok: false, reason: `candidate bundle upload for ${commit} failed (rc=${up.rc}, ref=${ref || '<none>'})` };
  }
  return { ok: true, bundle: { ref, commit, base } };
}

function mainGate(taskId, p) {
  const v = validateGatePayload(p);
  if (!v.ok) decline(taskId, p.run_id || null, v.reason);
  const f = v.f;

  // The gate kind proves the seat the same way, before any gate command runs.
  acceptOnTask(taskId, f.runId);

  // repo binding — the gate commit must live in THIS host's clone (never a clone).
  // With bundle_ref, the tip arrives as a fleet artifact instead: download, verify,
  // import into refs/offload/<commit>, and confirm the sha before any probe of the
  // local clone. Legacy payloads without bundle_ref keep the fetch-once probe.
  const repo = resolveRepoRoot();
  if (!repo.ok) decline(taskId, f.runId, repo.reason);
  let tempRef = '';
  SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-intake-'));
  if (f.bundleRef) {
    const imp = importGateBundle(repo.root, f, SCRATCH);
    if (!imp.ok) decline(taskId, f.runId, imp.reason);
    tempRef = imp.tempRef;
    if (!repoHasCommit(repo.root, f.commit)) {
      deleteGateTempRef(repo.root, tempRef);
      tempRef = '';
      decline(taskId, f.runId, `payload commit ${f.commit} is not present after importing gate bundle ${f.bundleRef} — refusing to run the gate`);
    }
  } else {
    const known = checkGateRepoKnown(repo.root, f);
    if (!known.ok) decline(taskId, f.runId, known.reason);
  }

  process.stderr.write(`offload-intake: task ${taskId}: running ctl gate commit=${f.commit} (${f.commands.length} command(s), repo ${repo.root})\n`);
  const wt = path.join(SCRATCH, 'gate-wt');
  const add = git(repo.root, ['worktree', 'add', '--detach', wt, f.commit], 60000);
  if (add.rc !== 0) {
    // Fail closed: nothing ran, so there is NO [ctl-gate] verdict to post. The error
    // goes on the task and the exit says the receipt is incomplete; the ctl reads no
    // verdict and refuses — it never falls back to a local gate.
    deleteGateTempRef(repo.root, tempRef);
    const why = `could not check out the gate commit into a scratch worktree (git worktree add rc=${add.rc}): ${firstLine(add.err || add.out)}`;
    process.stderr.write(`offload-intake: error: ${why}\n`);
    post(taskId, `offload-intake error: ${why}`);
    post(taskId, `[dispatch:${ROLE}] ${cleanToken(f.runId) || '-'} gate-error sha=${f.commit} log=-`);
    reportTaskBack(taskId, `offload-intake: 核對沒有跑：${why}`);
    cleanup();
    process.exit(1);
  }

  const g = runGateCommands(wt, f);

  // Ahead of the verdict line, so a ctl that has read rc= already sees it.
  if (g.notRun) post(taskId, `[ctl-gate] not_run ${g.notRun}`);
  // 1) the verdict line FIRST — the ctl parses exactly `[ctl-gate] rc=<n>` from this task
  const lost = post(taskId, `[ctl-gate] rc=${g.rc}`);
  if (lost) failPostRail(taskId, `[ctl-gate] line: ${lost}`);
  // 2) then the intake's own terminal line (observability; the ctl does not parse it)
  post(taskId, `[dispatch:${ROLE}] ${cleanToken(f.runId) || '-'} gate rc=${g.rc} sha=${f.commit} log=-`);

  // 3) the throwaway worktree goes (the scratch dir itself goes via cleanup/exit),
  //    then the bundle's temp ref — only the exact full ref name this run created.
  const rem = git(repo.root, ['worktree', 'remove', '--force', wt], 30000);
  if (rem.rc !== 0 && fs.existsSync(wt)) {
    process.stderr.write(`offload-intake: warn: git worktree remove failed (rc=${rem.rc}) for ${wt}: ${firstLine(rem.err || rem.out) || 'unknown error'}\n`);
    SCRATCH = '';
  }
  deleteGateTempRef(repo.root, tempRef);

  if (FAILED) handInFailure(taskId);
  reportTaskBack(taskId, `offload-intake: gate rc=${g.rc}`);
  process.stdout.write(`offload-intake: task ${taskId} gate rc=${g.rc} commit=${f.commit}\n`);
  cleanup();
  process.exit(0);
}

// --- main ------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !cleanToken(args[0])) usage();
  const taskId = args[0];

  // 1) read the task + payload. The text comes ONLY from the hub's copy of the dispatch
  // message (`fleet message verify`): this host's copy can be empty, cut or stale. A failed
  // hub read is retried; after that it declines, never falling back to the local text.
  let t = null;
  let hub = { text: null, why: '' };
  for (let read = 0; ; read += 1) {
    const show = fleet(['task', 'show', taskId, '--json'], 30000);
    if (show.error || show.rc !== 0) {
      decline(taskId, null, `fleet task show ${taskId} failed (rc=${show.error ? 'spawn' : show.rc}): ${firstLine(show.err || show.out)}`);
    }
    const doc = parseTaskShow(show.out);
    if (!doc) decline(taskId, null, `fleet task show ${taskId} returned no parseable JSON task document`);
    t = taskObject(doc);
    if (!t) decline(taskId, null, `fleet task show ${taskId} returned a document without a task object`);
    hub = textFromHub(taskId);
    if (hub.text || read >= BODY_REREADS) break;
    process.stderr.write(`offload-intake: task ${taskId}: no text from the hub on read ${read + 1} (${hub.why}); retrying in ${bodyRetryMs()} ms\n`);
    sleepMs(bodyRetryMs());
  }
  if (!hub.text) {
    const local = bodyMissing(t) ? "task body is empty in this host's courier (this is not a truncated payload) and " : '';
    decline(taskId, null, `${local}the original task text cannot be read from the hub (fleet message verify: ${hub.why})`);
  }
  const got = payloadFromTask({ body: hub.text }, taskId);
  if (!got.ok) decline(taskId, null, got.reason);
  const p = got.payload;
  // Identify OUR kind BEFORE any check can decline (MUST-FIX schema-decline-left-open):
  // the kind is what makes the child ours, and it is readable without trusting the rest
  // of the payload. A recognized kind with an unsupported schema is still our child — the
  // decline below posts the reason AND hands the task back (close); it is never left
  // running. A payload whose kind is not ours keeps IS_OFFLOAD_TASK false: refusal only,
  // its state stays what it was.
  IS_OFFLOAD_TASK = p.kind === GATE_KIND || p.kind === KIND;
  if (p.schema !== SCHEMA) {
    decline(taskId, p.run_id || null, `payload schema is ${JSON.stringify(p.schema)}, expected ${SCHEMA}`);
  }
  if (p.kind === GATE_KIND) {
    mainGate(taskId, p);
    return;
  }
  if (p.kind !== KIND) {
    decline(taskId, p.run_id || null, `payload kind is ${JSON.stringify(p.kind)}, expected ${JSON.stringify(KIND)}`);
  }
  const v = validatePayload(p);
  if (!v.ok) decline(taskId, p.run_id || null, v.reason);
  const f = v.f;

  // 2) prove the seat with a real write BEFORE anything else runs (the header's
  //    step 0): a refused write exits 2 here, the engine never starts.
  acceptOnTask(taskId, f.runId);

  // 2) repo binding — the payload's repo must already be a known clone here
  // (cwd clone, or a same-named candidate clone when payload.repo names it)
  const repo = resolveDispatchRepo(f);
  if (!repo.ok) decline(taskId, f.runId, repo.reason);
  f.repoRoot = repo.root;

  // 3) brief → prompt file (byte-for-byte; the contract is the prompt)
  SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-intake-'));
  const promptFile = path.join(SCRATCH, 'prompt.md');
  let rc = 0;
  if (f.brief !== null) {
    fs.writeFileSync(promptFile, f.brief, 'utf8');
  } else {
    const fr = fleet(['fetch', f.briefRef, promptFile], 120000);
    rc = fr.rc;
    if (rc !== 0 || !fs.existsSync(promptFile) || fs.statSync(promptFile).size === 0) {
      decline(taskId, f.runId, `brief artifact ${f.briefRef} is unreadable (fleet fetch rc=${rc}) — the full brief is the contract; refusing to run a truncated one`);
    }
  }

  // 4) run the rail with the payload's fields as flags
  process.stderr.write(`offload-intake: task ${taskId}: running the rail (branch ${f.branch}, base ${f.base}, repo ${repo.root})\n`);
  // The sender-held digest lock probe (the section above): when the sending ctl
  // already holds digest:<payload.task>, ONLY this dispatch's child process carries
  // AUTOPILOT_REFILL_CHILD=1 — the parent's own environment and every other fleet
  // call in this relay stay untouched. When the sender does NOT hold the lock, drop
  // any inherited marker from this process's env: another dispatch (different
  // run_id, different holder) must meet the digest lock and still be refused, never
  // ride a marker leaked from an earlier/outer identity.
  let railEnv = { ...process.env };
  delete railEnv.AUTOPILOT_REFILL_CHILD;
  if (senderHoldsDigestLock(t, p)) {
    process.stderr.write(`offload-intake: digest lock digest:${p.task} is held by the sender's courier; starting the rail as a refill child (AUTOPILOT_REFILL_CHILD=1)\n`);
    railEnv.AUTOPILOT_REFILL_CHILD = '1';
  }
  // The sender's ticket. When only its flags named it, the brief does not, and the build host used to
  // run with no ticket at all: no Fleet-Task trailer on the commit, no per-ticket lock. By env, not
  // --fleet-task: the flag re-runs the already-merged refusal the sender has decided on already
  // (its --allow-merged does not travel).
  if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(f.task || '')) railEnv.AUTOPILOT_FLEET_TASK = f.task;
  // Review belongs to the sending side: the rail must not auto-review a result it
  // only executed for another host (child-process env only, not this process).
  railEnv.AUTOPILOT_REVIEW_BY_CALLER = '1';
  const rail = run(DISPATCH_BIN, railArgs(f, promptFile), {
    cwd: repo.root,
    env: railEnv,
    stdio: ['ignore', 'pipe', 'inherit'],
    timeoutMs: 0, // the rail enforces its own timeouts (wall/idle/hard); never kill it early
  });
  const resultRaw = rail.out;
  const result = parseRailResult(resultRaw);

  // 5) committed results ship as a bundle too — only when the rail really
  //    committed a commit this clone can bundle (a real rail always has it;
  //    a stub's synthetic sha cannot be bundled, and bundling must never
  //    break a relay that otherwise completed). Bundle or upload failure is
  //    still a post-rail error when the commit IS present: the ctl refuses.
  let bundleStamp = null;
  if (result && result.status === 'committed' && cleanToken(result.commit) && repoHasCommit(repo.root, result.commit)) {
    const b = shipCandidateBundle(repo.root, f, result.commit, SCRATCH);
    if (!b.ok) {
      failPostRail(taskId, b.reason);
    } else {
      bundleStamp = b.bundle;
    }
  }
  // 6) publish: upload → terminal line → [offload:json] comment → close (this order)
  const resultFile = path.join(SCRATCH, 'result.json');
  let publishDoc = result || syntheticResult(f, rail.rc, resultRaw);
  // A non-committed result is normalized to the frozen contract shape BEFORE upload
  // (normalizeNonCommittedResult above); a committed result ships byte-identical.
  if (publishDoc.status !== 'committed') {
    publishDoc = normalizeNonCommittedResult(publishDoc, f);
  }
  if (bundleStamp) publishDoc.offload_bundle = bundleStamp;
  fs.writeFileSync(resultFile, JSON.stringify(publishDoc) + '\n');

  const up = fleet(['upload', resultFile, '--summary', `offload-intake result for task ${taskId}`], 300000);
  const ref = firstLine(up.out);
  if (up.rc !== 0 || !/^[0-9a-f]{64}$/.test(ref)) {
    failPostRail(taskId, `fleet upload of the result JSON failed (rc=${up.rc}, ref=${ref || '<none>'})`);
  }
  // The same sentence goes on the ticket and into the progress note. It never starts like a receipt
  // or artifact line, so a ctl of either age reads past it; a lost comment does not fail the relay.
  const said = verifySentence(publishDoc);
  if (said) post(taskId, `[verify] ${said}`);
  const line = terminalLine(publishDoc, f.runId);
  let lost = postReceipt(taskId, line);
  if (lost) failPostRail(taskId, `terminal line: ${lost}`);
  if (!FAILED) {
    lost = post(taskId, `[offload:json] ${ref}`);
    if (lost) failPostRail(taskId, `[offload:json] line: ${lost}`);
  }
  if (FAILED) handInFailure(taskId);
  const published = result ? (result.status || 'failure') : 'failure';
  reportTaskBack(taskId, `offload-intake: 已回報 ${published}${said ? `；${said}` : ''}`);
  process.stdout.write(`offload-intake: task ${taskId} relayed status=${published} sha=see-receipt ref=${ref}\n`);
  cleanup();
  // A lane_busy result is a fully reported-back run (the receipt, the artifact and
  // the terminal line are all out), but it is not success: exit 75 so a sender that
  // reads the exit code can retry later instead of reading lane_busy as committed.
  process.exit(published === 'lane_busy' ? 75 : 0);
}

// Testable pure surface: the result-document repair the ctl's validator consumes.
// Requiring this module never runs the intake — main below is guarded.
module.exports = { normalizeNonCommittedResult, nonCommittedErrorLine };

if (require.main === module) {
  process.on('exit', cleanup);
  main();
}
