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
//   1. `fleet task show <id> --json` — the payload JSON is the LAST line of the task
//      text (title + body), one line, verbatim, except for the one Fleet-Task trailer
//      fleet appends after it when it creates a real task
//      (`Fleet-Task: <26-char uppercase alnum id>`, optionally followed by
//      ` (put this line as a git trailer on commits for this task)`): that exact line,
//      at most one, is skipped before taking the payload line, and its id must equal
//      the task being accepted. Unreadable task, no parseable payload
//      line, `schema != 1`, an unknown `kind`, or a missing required field is a
//      DECLINE: the reason is written on the task and exit is 2, and neither a rail
//      nor a gate run is ever started. Two kinds share this envelope and the repo
//      binding below: "hetero_dispatch" (steps 3-5, the full rail run — required
//      fields branch, base, and a brief — inline `brief` or `brief_ref`) and
//      "hetero_ctl_gate" (the GATE kind, documented after the exit codes — required
//      fields commit, repo, commands).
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
//      runner cc-shim (a payload runner of any other name is declined). The rail's
//      stdout is the complete result JSON (frozen contract); a rail crash that emits
//      none is published as a synthetic `failure` document so the ctl still receives
//      a complete-result artifact. A NON-committed result is normalized to the
//      frozen-contract shape before upload (normalizeNonCommittedResult: branch and
//      commit null, runner/model/base/counts filled from the payload, error verbatim
//      — the rail's precondition failures emit branch as a string, which the ctl's
//      validator would mask as offload_result_invalid); a committed result ships
//      byte-identical.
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
//      host's clone — the same fetch-once rule as the dispatch kind (a stale clone
//      of the SAME repo passes after the fetch; a clone of a DIFFERENT repo never
//      gains the commit) — otherwise DECLINE (the payload's repo is not a known
//      clone here; the adapter never clones).
//   3. `git worktree add --detach <scratch>/gate-wt <commit>` — a throwaway
//      worktree of the host's OWN clone checked out at the payload's commit.
//   4. payload.commands run IN ORDER in that worktree, each under
//      `setsid timeout --kill-after=5 <sec> bash -c <cmd>` (the same group-kill
//      construction as the local tip-verify). ONLY the payload's command array is
//      executed — no other payload field is spliced into a command. Per-command
//      deadline 1800 s (OFFLOAD_INTAKE_GATE_TIMEOUT overrides in seconds); the
//      first non-zero rc stops the run and IS the verdict.
//   5. Answer on the SAME task: the verdict comment `[ctl-gate] rc=<n>` is written
//      FIRST (the ctl parses exactly that line), then the intake's own terminal
//      line `[dispatch:offload-intake] <run_id|-> gate rc=<n> sha=<commit> log=-`
//      via `fleet task update`. The throwaway worktree is removed after the run.
//      A gate that cannot even be checked out posts NO [ctl-gate] line (nothing
//      ran): the error goes on the task and the exit is 1 — the ctl reads no
//      verdict and refuses, never falling back to a local run.
//
// Test seams (env):  AUTOPILOT_FLEET_BIN / FLEET_BIN (default `fleet`) ·
//   OFFLOAD_INTAKE_DISPATCH_BIN (default <this dir>/dispatch-hetero.sh) ·
//   OFFLOAD_INTAKE_REPO_ROOT (default: the git root of the cwd) ·
//   OFFLOAD_INTAKE_GATE_TIMEOUT (per-command gate deadline, seconds; default 1800).
// Test: scripts/offload-intake.test.sh (fake fleet + fake rail stubs; rail happy
// path, wrong-kind decline, unknown-repo decline, gate pass / gate fail / gate
// unknown-repo / gate non-hex-commit decline) and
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

const ROLE = 'offload-intake';
const SCHEMA = 1;
const KIND = 'hetero_dispatch';
const GATE_KIND = 'hetero_ctl_gate';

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

function fleet(args, timeoutMs) {
  const r = run(FLEET_BIN, args, { timeoutMs });
  if (r.error) process.stderr.write(`offload-intake: ${FLEET_BIN} ${args[0]} ${args[1] || ''} failed to start: ${r.error.message}\n`);
  return r;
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
    brief,
    briefRef,
  };
  // run_id: real payloads always carry the round's run id (the ctl generates one when
  // none resolved). Without it the ctl cannot bind the receipt and will refuse the
  // pair there; the run itself is still well-formed, so this is NOT a decline.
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

// normalizeNonCommittedResult — bring a NON-committed rail result to the frozen
// contract shape before upload (a committed result is shipped untouched). The rail's
// precondition failures (die_precondition) emit `branch` as the requested-branch
// STRING, but the ctl's validator requires branch/commit null on every non-committed
// result — an un-normalized document would come back as offload_result_invalid
// (bad:branch_not_null) and the remote reason would be masked a second time.
//   branch, commit -> null (a non-committed result never carries either)
//   runner, model  -> the rail's value when a non-empty string, else the payload's,
//                     else "unknown"
//   base           -> the rail's value when a string, else the payload's base
//   files_changed / insertions / deletions -> the rail's number, else 0
//   error          -> kept VERBATIM (never rewritten or truncated; a MISSING field
//                     reads as null — String(undefined) would publish the literal
//                     "undefined"; an object/array is stringified to its JSON form,
//                     first 300 characters — String() would be "[object Object]")
function normalizeNonCommittedResult(doc, f) {
  const out = { ...doc };
  out.branch = null;
  out.commit = null;
  const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v : null);
  out.runner = nonEmpty(doc.runner) || nonEmpty(f.runner) || 'unknown';
  out.model = nonEmpty(doc.model) || nonEmpty(f.model) || 'unknown';
  out.base = typeof doc.base === 'string' ? doc.base : f.base;
  for (const k of ['files_changed', 'insertions', 'deletions']) {
    if (typeof doc[k] !== 'number') out[k] = 0;
  }
  if (doc.error === undefined) out.error = null;
  else if (doc.error !== null && typeof doc.error === 'object') out.error = JSON.stringify(doc.error).slice(0, 300);
  else if (typeof doc.error !== 'string') out.error = String(doc.error);
  return out;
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

// Same known-clone rule as the dispatch kind, probing the gate commit instead of the
// base: present → ok; absent with an origin remote → one fetch, re-probe; still
// absent → the payload's repo is not a known clone here (the adapter never clones).
function checkGateRepoKnown(root, f) {
  const probe = { desc: `payload commit ${f.commit}`, has: () => repoHasCommit(root, f.commit) };
  if (probe.has()) return { ok: true };
  if (git(root, ['remote', 'get-url', 'origin'], 10000).rc === 0) {
    const fetchR = git(root, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin'], 300000);
    if (fetchR.rc !== 0) {
      process.stderr.write(`offload-intake: warn: git fetch origin failed (rc=${fetchR.rc}): ${firstLine(fetchR.err)}\n`);
    }
    if (probe.has()) return { ok: true };
  }
  const where = f.repo ? ` (${f.repo})` : '';
  return { ok: false, reason: `${probe.desc} is not present in the local clone${where} — the payload's repo is not a known clone on this host (the adapter never clones)` };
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
function runGateCommands(wt, f) {
  const sec = gateCmdTimeoutSec();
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
    if (rc !== 0) {
      const tail = String(r.out || '').split('\n').map((x) => x.trimEnd()).filter(Boolean).slice(-5).join(' | ');
      process.stderr.write(`offload-intake: gate command ${i + 1} rc=${rc}${tail ? ` (tail: ${tail})` : ''}\n`);
      return { rc, index: i };
    }
  }
  return { rc: 0, index: -1 };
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
    fleet(['task', 'update', taskId, `[dispatch:${ROLE}] ${cleanToken(f.runId) || '-'} gate-error sha=${f.commit} log=-`], 60000);
    const cmErr = fleet(['task', 'comment', taskId, `offload-intake error: ${why}`], 60000);
    if (cmErr.rc !== 0) process.stderr.write(`offload-intake: warn: error comment failed (rc=${cmErr.rc})\n`);
    cleanup();
    process.exit(1);
  }

  const g = runGateCommands(wt, f);

  // 1) the verdict line FIRST — the ctl parses exactly `[ctl-gate] rc=<n>` from this task
  const verdict = fleet(['task', 'comment', taskId, `[ctl-gate] rc=${g.rc}`], 60000);
  if (verdict.rc !== 0) failPostRail(taskId, `fleet task comment ([ctl-gate] line) failed (rc=${verdict.rc}): ${firstLine(verdict.err || verdict.out)}`);
  // 2) then the intake's own terminal line (observability; the ctl does not parse it)
  const up = fleet(['task', 'update', taskId, `[dispatch:${ROLE}] ${cleanToken(f.runId) || '-'} gate rc=${g.rc} sha=${f.commit} log=-`], 60000);
  if (up.rc !== 0) failPostRail(taskId, `fleet task update (gate terminal line) failed (rc=${up.rc}): ${firstLine(up.err || up.out)}`);

  // 3) the throwaway worktree goes (the scratch dir itself goes via cleanup/exit),
  //    then the bundle's temp ref — only the exact full ref name this run created.
  const rem = git(repo.root, ['worktree', 'remove', '--force', wt], 30000);
  if (rem.rc !== 0) process.stderr.write(`offload-intake: warn: git worktree remove failed (rc=${rem.rc}); pruning\n`);
  git(repo.root, ['worktree', 'prune'], 15000);
  deleteGateTempRef(repo.root, tempRef);

  if (FAILED) {
    cleanup();
    process.exit(1);
  }
  process.stdout.write(`offload-intake: task ${taskId} gate rc=${g.rc} commit=${f.commit}\n`);
  cleanup();
  process.exit(0);
}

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
  const got = payloadFromTask(t, taskId);
  if (!got.ok) decline(taskId, null, got.reason);
  const p = got.payload;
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
  // 6) publish: upload → terminal line → [offload:json] comment (this order)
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
  const line = terminalLine(publishDoc, f.runId);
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
