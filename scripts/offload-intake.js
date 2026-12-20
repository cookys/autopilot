#!/usr/bin/env node
'use strict';

// offload-intake.js — build-host intake adapter for ctl dispatch offload
// (plan project/plans/2026-12-20-ctl-dispatch-offload.md §0/§4/§5(e); the ctl-side
// contract — payload shape, terminal-line grammar, [offload:json] artifact — is the
// "offload to the build host" comment block in scripts/dispatch-hetero.sh).
//
// Usage:  offload-intake.js <fleet-task-id>
//
// What it does, in order:
//   1. `fleet task show <id> --json` — the payload JSON is the LAST line of the task
//      text (title + body), one line, verbatim. Unreadable task, no parseable payload
//      line, `schema != 1` or `kind != "hetero_dispatch"`, or a missing required field
//      (branch, base, and a brief — inline `brief` or `brief_ref`) is a DECLINE: the
//      reason is written on the task and exit is 2; the rail is never started.
//   2. Repo binding: the adapter runs in THIS host's clone of the payload's repo —
//      the git root of the cwd (or OFFLOAD_INTAKE_REPO_ROOT). The payload's
//      `base_sha` (or `base` ref when base_sha is absent) must resolve in that clone;
//      one `git fetch --no-tags origin` is attempted when an origin remote exists and
//      the sha is not there yet (a stale clone of the SAME repo), and the check is
//      re-run. Still unresolvable → the payload's repo is not a known clone on this
//      host → DECLINE (exit 2); the adapter never clones a repo by itself.
//   3. The brief is written byte-for-byte to a scratch prompt file (the inline
//      `brief` is the contract; when `brief_ref` carries it, `fleet fetch` retrieves
//      the full artifact — a truncated body is never run).
//   4. `scripts/dispatch-hetero.sh` is run with the payload's fields mapped to rail
//      flags — --branch, --base, --runner, --model, --effort, --size, --timeout
//      (timeouts.wall), --idle-timeout (timeouts.idle), --hard-timeout
//      (timeouts.hard), --publish-branch, --run-id (payload.run_id, so the result
//      JSON's run_id binds to the ctl's submitted round) and --prompt-file. Every
//      other payload field is IGNORED (unknown fields are never spliced into the
//      command line). The rail's stdout is the complete result JSON (frozen
//      contract); a rail crash that emits none is published as a synthetic
//      `failure` document so the ctl still receives a complete-result artifact.
//   5. After the rail ends, on the SAME task, in this order (the ctl reads both):
//      a. `fleet upload <result.json> --summary …` → ref (sha256);
//      b. the terminal receipt line via `fleet task update` (the progress field),
//         grammar `[dispatch:offload-intake] <run_id> <status> sha=<sha|-> log=<path|->`
//         — sha only for status=committed (the result's commit), else `-`;
//      c. the `[offload:json] <ref>` comment via `fleet task comment`.
//
// Exit codes:  0 = a rail run was relayed (the receipt pair is posted; the outcome
//                status lives on the task and in the artifact, not in this exit code)
//              1 = intake error after the rail ran (upload/terminal-line/comment
//                failure — the receipt pair is incomplete; the ctl times out and
//                refuses, never falls back)
//              2 = declined (the rail was NOT run; the reason is on the task)
//              64 = usage error
//
// Test seams (env):  AUTOPILOT_FLEET_BIN / FLEET_BIN (default `fleet`) ·
//   OFFLOAD_INTAKE_DISPATCH_BIN (default <this dir>/dispatch-hetero.sh) ·
//   OFFLOAD_INTAKE_REPO_ROOT (default: the git root of the cwd).
// Test: scripts/offload-intake.test.sh (fake fleet + fake rail stubs; happy path,
// wrong-kind decline, unknown-repo decline).

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROLE = 'offload-intake';
const SCHEMA = 1;
const KIND = 'hetero_dispatch';

// --- seams -------------------------------------------------------------------

const FLEET_BIN = process.env.AUTOPILOT_FLEET_BIN || process.env.FLEET_BIN || 'fleet';
const DISPATCH_BIN =
  process.env.OFFLOAD_INTAKE_DISPATCH_BIN || path.join(__dirname, 'dispatch-hetero.sh');
const REPO_ROOT_SEAM = process.env.OFFLOAD_INTAKE_REPO_ROOT || '';

let SCRATCH = '';
let FAILED = false; // post-rail failure (upload/terminal-line/comment) — exit 1 path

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
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    // timeoutMs 0 = no timeout (the rail call); unset falls back to 30 s.
    timeout: opts.timeoutMs === 0 ? undefined : opts.timeoutMs || 30000,
    maxBuffer: 64 * 1024 * 1024,
    cwd: opts.cwd || process.cwd(),
    stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
    env: opts.env || process.env,
  });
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

function fleet(args, timeoutMs) {
  const r = run(FLEET_BIN, args, { timeoutMs });
  if (r.error) process.stderr.write(`offload-intake: ${FLEET_BIN} ${args[0]} ${args[1] || ''} failed to start: ${r.error.message}\n`);
  return r;
}

function git(repoRoot, args, timeoutMs) {
  return run('git', ['-C', repoRoot, ...args], { timeoutMs: timeoutMs || 15000 });
}

// --- decline path (pre-rail): reason on the task, exit 2, rail never starts ---

function decline(taskId, runId, reason) {
  const rid = cleanToken(runId) || '-';
  const line = `[dispatch:${ROLE}] ${rid} declined sha=- log=-`;
  process.stderr.write(`offload-intake: declined: ${reason}\n`);
  // Best effort — the reason still reaches the task even when only one write lands.
  const up = fleet(['task', 'update', taskId, line], 60000);
  if (up.rc !== 0) process.stderr.write(`offload-intake: warn: task update failed (rc=${up.rc}): ${firstLine(up.err || up.out)}\n`);
  const cm = fleet(['task', 'comment', taskId, `offload-intake declined: ${reason}`], 60000);
  if (cm.rc !== 0) process.stderr.write(`offload-intake: warn: task comment failed (rc=${cm.rc}): ${firstLine(cm.err || cm.out)}\n`);
  cleanup();
  process.exit(2);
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

function taskObject(doc) {
  return doc && typeof doc.task === 'object' && doc.task !== null ? doc.task : doc;
}

// The payload JSON is the LAST non-empty line of the task text (title + body).
function payloadFromTask(t) {
  const parts = [];
  for (const f of [t.title, t.body, t.description]) {
    if (typeof f === 'string' && f.trim()) parts.push(f);
  }
  if (!parts.length) return { ok: false, reason: 'the task carries no text (title/body are both empty)' };
  const lines = parts.join('\n').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (!lines.length) return { ok: false, reason: 'the task text is empty' };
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

// Returns { ok, reason } or { ok: true, f: <normalized mapped fields> }.
function validatePayload(p) {
  if (p.schema !== SCHEMA) {
    return { ok: false, reason: `payload schema is ${JSON.stringify(p.schema)}, expected ${SCHEMA}` };
  }
  if (p.kind !== KIND) {
    return { ok: false, reason: `payload kind is ${JSON.stringify(p.kind)}, expected ${JSON.stringify(KIND)}` };
  }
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
    brief,
    briefRef,
  };
  // run_id: real payloads always carry the round's run id (the ctl generates one when
  // none resolved). Without it the ctl cannot bind the receipt and will refuse the
  // pair there; the run itself is still well-formed, so this is NOT a decline.
  return { ok: true, f };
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

// One fetch when origin exists and the object is not there yet: a stale clone of the
// same repo passes after the fetch; a clone of a DIFFERENT repo never gains the sha.
function checkRepoKnown(root, f) {
  const probe = f.baseSha
    ? { desc: `payload base_sha ${f.baseSha}`, has: () => repoHasCommit(root, f.baseSha) }
    : { desc: `payload base ${f.base}`, has: () => repoHasRef(root, f.base) };
  if (probe.has()) return { ok: true };
  if (git(root, ['remote', 'get-url', 'origin'], 10000).rc === 0) {
    const fetchR = git(root, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin'], 300000);
    if (fetchR.rc !== 0) {
      process.stderr.write(`offload-intake: warn: git fetch origin failed (rc=${fetchR.rc}): ${firstLine(fetchR.err)}\n`);
    }
    if (probe.has()) return { ok: true };
  }
  return { ok: false, reason: `${probe.desc} is not present in the local clone — the payload's repo is not a known clone on this host (the adapter never clones)` };
}

// --- rail flags (known fields only; unknown payload fields are ignored) ----------

function railArgs(f, promptFile) {
  const a = ['--branch', f.branch, '--base', f.base, '--prompt-file', promptFile];
  if (f.runner) a.push('--runner', f.runner);
  if (f.model) a.push('--model', f.model);
  if (f.effort) a.push('--effort', f.effort);
  if (f.size) a.push('--size', f.size);
  if (f.wall) a.push('--timeout', f.wall);
  if (f.idle) a.push('--idle-timeout', f.idle);
  if (f.hard) a.push('--hard-timeout', f.hard);
  if (f.publishBranch) a.push('--publish-branch', f.publishBranch);
  if (f.runId) a.push('--run-id', f.runId);
  return a;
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

function failPostRail(taskId, why) {
  FAILED = true;
  POST_RAIL_ERROR = why;
  process.stderr.write(`offload-intake: error: ${why}\n`);
}
let POST_RAIL_ERROR = '';

// --- main ------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !cleanToken(args[0])) usage();
  const taskId = args[0];

  // 1) read the task + payload
  const show = fleet(['task', 'show', taskId, '--json'], 30000);
  if (show.error || show.rc !== 0) {
    decline(taskId, null, `fleet task show ${taskId} failed (rc=${show.error ? 'spawn' : show.rc}): ${firstLine(show.err || show.out)}`);
  }
  const doc = parseTaskShow(show.out);
  if (!doc) decline(taskId, null, `fleet task show ${taskId} returned no parseable JSON task document`);
  const t = taskObject(doc);
  if (!t) decline(taskId, null, `fleet task show ${taskId} returned a document without a task object`);
  const got = payloadFromTask(t);
  if (!got.ok) decline(taskId, null, got.reason);
  const v = validatePayload(got.payload);
  if (!v.ok) decline(taskId, got.payload.run_id || null, v.reason);
  const f = v.f;

  // 2) repo binding — the payload's repo must already be a known clone here
  const repo = resolveRepoRoot();
  if (!repo.ok) decline(taskId, f.runId, repo.reason);
  const known = checkRepoKnown(repo.root, f);
  if (!known.ok) decline(taskId, f.runId, known.reason);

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
  const rail = run(DISPATCH_BIN, railArgs(f, promptFile), {
    cwd: repo.root,
    stdio: ['ignore', 'pipe', 'inherit'],
    timeoutMs: 0, // the rail enforces its own timeouts (wall/idle/hard); never kill it early
  });
  const resultRaw = rail.out;
  const result = tryParse(resultRaw);

  // 5) publish: upload → terminal line → [offload:json] comment (this order)
  const resultFile = path.join(SCRATCH, 'result.json');
  fs.writeFileSync(resultFile, result ? resultRaw.trim() + '\n' : JSON.stringify(syntheticResult(f, rail.rc, resultRaw)) + '\n');

  const up = fleet(['upload', resultFile, '--summary', `offload-intake result for task ${taskId}`], 300000);
  const ref = firstLine(up.out);
  if (up.rc !== 0 || !/^[0-9a-f]{64}$/.test(ref)) {
    failPostRail(taskId, `fleet upload of the result JSON failed (rc=${up.rc}, ref=${ref || '<none>'})`);
  }
  const line = terminalLine(result || syntheticResult(f, rail.rc, resultRaw), f.runId);
  const upTask = fleet(['task', 'update', taskId, line], 60000);
  if (upTask.rc !== 0) {
    failPostRail(taskId, `fleet task update (terminal line) failed (rc=${upTask.rc}): ${firstLine(upTask.err || upTask.out)}`);
  }
  let cm;
  if (FAILED) {
    cm = fleet(['task', 'comment', taskId, `offload-intake error: ${POST_RAIL_ERROR}`], 60000);
  } else {
    cm = fleet(['task', 'comment', taskId, `[offload:json] ${ref}`], 60000);
  }
  if (cm.rc !== 0) {
    failPostRail(taskId, `fleet task comment failed (rc=${cm.rc}): ${firstLine(cm.err || cm.out)}`);
  }
  const published = result ? (result.status || 'failure') : 'failure';
  if (FAILED) {
    cleanup();
    process.exit(1);
  }
  process.stdout.write(`offload-intake: task ${taskId} relayed status=${published} sha=see-receipt ref=${ref}\n`);
  cleanup();
  process.exit(0);
}

process.on('exit', cleanup);
main();
