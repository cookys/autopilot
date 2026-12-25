#!/usr/bin/env node
'use strict';
// Kimi clean-brief dispatch: the one entry that lets a NON-private lane's mechanical role reach the
// Kimi broker. The Chinese-model gate (scripts/lib/cn-model-dispatch-gate.js) is not changed and not
// loosened here; this script builds the only shape that gate can pass:
//   1. a fresh sandbox outside every git work tree holding only the brief (the gate's cwd);
//   2. a tier, a --source-repo (shingle check) and the clean-sandbox brief template;
//   3. a one-commit send repo whose every file equals a gated file byte for byte (sha256 read back),
//      because the broker clones a git repo into AUTOPILOT_KIMI_BROKER_WORK_ROOT (/srv/kimi-work).
// Private lanes and any private-data job are refused at entry. Output is never merged: the result JSON
// always carries needs_non_cn_review:true and the patch lands in --patch-out, not in any repo.
//
// From-scratch entry (--from-scratch, off by default: config kimi_scratch_entry or AUTOPILOT_KIMI_SCRATCH=1): for a
// race lane's from-scratch build (allowlist routing-table.json kimi_scratch_lanes). The gate cwd is an empty directory
// under AUTOPILOT_KIMI_BROKER_WORK_ROOT (/srv/kimi-work) holding only the brief, never git-initialised and never under
// a git work tree; --source-repo (the race repo) is only compared by the gate's shingle check, no file of it is sent.
// Any role (implementer included) is allowed on this entry only; the mechanical-role entry above is unchanged.
//
// pi-minimax engine (--engine pi-minimax, needs --from-scratch, tier T0 only): the same from-scratch entry checks, but MiniMax runs
// through pi (scripts/lib/pi-rpc-run.js) on this host, with no broker and no send repo. The sandbox is a fresh empty mkdtemp
// directory under XDG_RUNTIME_DIR (else TMPDIR) holding only the brief; the unchanged gate runs with runner pi / endpoint minimax
// before pi starts; the sandbox is deleted at the end and the patch (new or changed files vs. the brief-only start) is written to --patch-out.
//
// Usage: node scripts/kimi-clean-dispatch.js --brief FILE --lane L --role R --tier T0|T1
//          --source-repo DIR --no-private-data --out RESULT.json [--patch-out FILE] [--model M]
//          [--timeout-s N] [--run-id ID] [--check-only] [--from-scratch] [--engine kimi|pi-minimax|endpoint] [--endpoint glm|minimax] [--pi-bin PI]
// Exit: 0 done (or check-only clean), 1 dispatched but not done, 2 refused before anything was sent, 64 usage.
// Test seams (no real Kimi): AUTOPILOT_KIMI_BROKER_SOCK / _WORK_ROOT / AUTOPILOT_KIMI_GROUP_WRAPPER.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');
const gate = require('./lib/cn-model-dispatch-gate');
const client = require('./lib/cursor-broker-client');
const routingTable = require('./lib/routing-table');
const dataClass = require('./lib/data-class-policy');
const { localSandboxWorktreeParent } = require('./lib/local-sandbox-parent');
const { configPath } = require('./lib/config-path');
const { REPO_SELECTING } = require('../src/status/git-env');

const REVIEW_NOTE = 'Kimi (Moonshot) output: needs review by a non-CN engine before it enters any repo; this path never auto-merges.';
const SEND_REPO_PREFIX = /^(?:\/run\/user\/\d+|\/dev\/shm|\/tmp)\//;
const OPTS = new Set(['brief', 'lane', 'role', 'tier', 'source-repo', 'out', 'patch-out', 'model', 'timeout-s', 'run-id', 'engine', 'endpoint', 'pi-bin']);
const ENDPOINT_MODELS = { glm: 'glm-4.6', minimax: 'MiniMax-M2' };
const FLAGS = new Set(['no-private-data', 'check-only', 'from-scratch']);
const PI_NOTE = 'From-scratch MiniMax (via pi) output: a non-CN engine (the game lead) must review it before anything is committed into the race repo; MiniMax touched no repo, the patch exists only at --patch-out.';
const SCRATCH_NOTE = 'From-scratch Kimi output: a non-CN engine (the game lead) must review it before anything is committed into the race repo; Kimi touched no repo, the patch exists only at --patch-out.';

class Refusal extends Error { constructor(cls, detail) { super(`kimi_clean_refused ${cls}: ${detail}`); this.cls = cls; } }

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--')) throw new Refusal('usage', `unexpected argument ${argv[i]}`);
    if (FLAGS.has(k)) { a[k] = true; continue; }
    if (!OPTS.has(k) || argv[i + 1] === undefined) throw new Refusal('usage', `bad or valueless option ${argv[i]}`);
    a[k] = argv[++i];
  }
  if (a.engine !== undefined && !['kimi', 'pi-minimax', 'endpoint'].includes(a.engine)) throw new Refusal('usage', `unknown --engine ${a.engine} (kimi, pi-minimax or endpoint)`);
  if (a.engine === 'endpoint' && !Object.hasOwn(ENDPOINT_MODELS, a.endpoint)) throw new Refusal('usage', '--endpoint must be glm or minimax');
  for (const k of ['brief', 'lane', 'role', 'tier', 'source-repo', 'out']) if (!a[k]) throw new Refusal('usage', `missing --${k}`);
  return a;
}

// Entry exclusions: private lanes (data_class private or unregistered, via data-class-policy laneEntry), non-mechanical roles,
// jobs that read the operator's private data (declared by the caller), and a gate that has been switched off.
function scratchEnabled(env) {
  if (env.AUTOPILOT_KIMI_SCRATCH === '1') return true;
  if (env.AUTOPILOT_KIMI_SCRATCH === '0') return false;
  try { return JSON.parse(fs.readFileSync(configPath({ env }), 'utf8')).kimi_scratch_entry === true; } catch { return false; }
}

// A directory is under a git work tree when it or any ancestor holds a .git (dir or file).
function underGitTree(dir) {
  for (let d = fs.realpathSync(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (d === path.dirname(d)) return '';
  }
}

function entryChecks(a, env) {
  if (a.engine === 'pi-minimax' || a.engine === 'endpoint') {
    if (!a['from-scratch']) throw new Refusal('engine_needs_scratch', a.engine + ' requires --from-scratch');
    scratchEntryChecks(a, env);
    if (a.engine === 'pi-minimax' && a.tier.toUpperCase() !== 'T0') throw new Refusal('tier', 'pi-minimax accepts tier T0 only (the CN gate takes MiniMax at T0 only)');
    return;
  }
  if (a['from-scratch']) return scratchEntryChecks(a, env);
  if (env.AUTOPILOT_TEST_CN_GATE_OFF === '1') throw new Refusal('gate_off', 'AUTOPILOT_TEST_CN_GATE_OFF is set; this path always runs the real gate');
  if (!a['no-private-data']) throw new Refusal('private_data_unattested', 'pass --no-private-data only for a job that reads no operator private data');
  const mech = routingTable.poolMechRoute();
  const lane = a.lane.trim().toLowerCase();
  // Private = data-class-policy says private: registered private or unregistered, and an unreadable
  // or corrupt registry fails closed to private. A registered internal lane is the only non-private
  // shape here; registered infra is still refused.
  if (dataClass.laneIsPrivate(lane, undefined, env)) throw new Refusal('private_lane', `lane ${lane} is private (registered private, unregistered, or registry unreadable)`);
  const info = dataClass.laneEntry(lane, dataClass.loadLanes(env));
  if (info.data_class !== 'internal' || !info.registered) throw new Refusal('private_lane', `lane ${lane} is ${info.registered ? info.data_class : 'unregistered (treated as private)'}`);
  if (!(mech.roles || []).includes(a.role)) throw new Refusal('role_not_mechanical', `role ${a.role} (mechanical roles: ${(mech.roles || []).join(', ')})`);
  if (!['T0', 'T1'].includes(a.tier.toUpperCase())) throw new Refusal('tier', 'tier must be T0 or T1');
}

// From-scratch entry: same exclusions in the same order of strength (private lanes first), then the allowlist.
function scratchEntryChecks(a, env) {
  if (env.AUTOPILOT_TEST_CN_GATE_OFF === '1') throw new Refusal('gate_off', 'AUTOPILOT_TEST_CN_GATE_OFF is set; this path always runs the real gate');
  if (!scratchEnabled(env)) throw new Refusal('scratch_disabled', 'from-scratch entry is off (config kimi_scratch_entry or AUTOPILOT_KIMI_SCRATCH=1)');
  if (!a['no-private-data']) throw new Refusal('private_data_unattested', 'pass --no-private-data only for a job that reads no operator private data');
  const mech = routingTable.poolMechRoute();
  const lane = a.lane.trim().toLowerCase();
  // A registered non-internal lane is private; an unreadable or corrupt registry is private too
  // (fail-closed, as the old loadLanes() throw was). An unregistered lane is private by default
  // as well, but a race lane matching kimi_scratch_lanes may still pass: the pattern check
  // below is what admits it.
  let lanes;
  try { lanes = dataClass.loadLanes(env); } catch { throw new Refusal('private_lane', `lane ${lane} is private (registry unreadable)`); }
  if (dataClass.laneIsPrivate(lane, lanes)) {
    const info = dataClass.laneEntry(lane, lanes);
    if (info.registered) throw new Refusal('private_lane', `lane ${lane} is ${info.data_class}`);
    // Unregistered: falls through to the scratch-pattern allowlist below.
  }
  const info = dataClass.laneEntry(lane, lanes);
  if (info.registered && info.data_class !== 'internal') throw new Refusal('private_lane', `lane ${lane} is ${info.data_class}`);
  const patterns = ((routingTable.load().kimi_scratch_lanes || {}).patterns || []).map((p) => new RegExp(p));
  if (!patterns.some((re) => re.test(lane))) throw new Refusal('lane_not_scratch', `lane ${lane} is not in routing-table kimi_scratch_lanes (race lanes only)`);
  const roles = new Set([...(mech.roles || []), 'implementer']);
  if (!roles.has(a.role)) throw new Refusal('role_not_allowed', `role ${a.role} (from-scratch roles: ${[...roles].join(', ')})`);
  if (!['T0', 'T1'].includes(a.tier.toUpperCase())) throw new Refusal('tier', 'tier must be T0 or T1');
}

function listFiles(root) {
  const out = new Map();
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && !e.isSymbolicLink()) {
        const buf = fs.readFileSync(full);
        out.set(path.relative(root, full), { bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
      } else throw new Refusal('unexpected_entry', `non-regular entry ${path.relative(root, full)}`);
    }
  })(root);
  return out;
}
const sameMap = (x, y) => x.size === y.size && [...x].every(([k, v]) => y.has(k) && y.get(k).sha256 === v.sha256 && y.get(k).bytes === v.bytes);
const readback = (m) => [...m].sort().map(([file, v]) => ({ file, ...v }));

function gitEnv() {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of REPO_SELECTING) delete env[k];
  return env;
}
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// Text unified diff of before/after file sets: git diff --no-index over two directories, headers rewritten to a/ and b/.
function diffDirs(before, after) {
  const r = spawnSync('git', ['diff', '--no-index', '--binary', '--', before, after], { env: gitEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && r.status !== 1) throw new Refusal('diff_failed', `git diff --no-index exit ${r.status}`);
  const strip = (p) => p.replace(/^\//, '');
  const pa = `a/${strip(before)}/`; const pb = `b/${strip(after)}/`; const pc = `a/${strip(after)}/`; const pd = `b/${strip(before)}/`;
  let inHeader = false;
  return r.stdout.split('\n').map((line) => {
    if (line.startsWith('diff --git ')) { inHeader = true; return line.split(pa).join('a/').split(pb).join('b/').split(pc).join('a/').split(pd).join('b/'); }
    if (/^@@ |^Binary files |^GIT binary patch/.test(line)) inHeader = false;
    return inHeader ? line.split(pa).join('a/').split(pb).join('b/').split(pc).join('a/').split(pd).join('b/') : line;
  }).join('\n');
}

function runEndpoint(engine, env, work, home, timeout) {
  const resolved = spawnSync('bash', [path.join(__dirname, 'resolve-endpoint.sh'), engine.endpoint], { env, encoding: 'utf8' });
  if (resolved.status !== 0) throw new Refusal('endpoint_unavailable', engine.endpoint);
  const { base_url, token_env } = JSON.parse(resolved.stdout);
  const start = Date.now();
  const r = spawnSync('claude', ['-p', '--setting-sources', '', '--model', engine.model, '--output-format', 'json',
    '--no-session-persistence', '--strict-mcp-config', '--restricted', '--permission-mode', 'dontAsk',
    '--tools', 'Read,Write,Edit', '--allowedTools', 'Read(./**),Write(./**),Edit(./**)'], {
    // auto-update off: the child reads no user settings, so the account-level
    // disable never applies (Fleet-Task 01MAD3WH9H4FGKWFCME0H944AR).
    cwd: work, env: { PATH: env.PATH, HOME: home, ANTHROPIC_BASE_URL: base_url, ANTHROPIC_AUTH_TOKEN: env[token_env], DISABLE_AUTOUPDATER: '1' },
    input: fs.readFileSync(path.join(work, 'brief.md')), encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024,
  });
  let report;
  try { report = JSON.parse(r.stdout); } catch { /* interrupted CLI may return no JSON */ }
  return { status: r.status === 0 && (!Number.isInteger(report?.num_turns) || report.is_error) ? 1 : r.status,
    signal: r.signal, rounds: report?.num_turns ?? null, duration_s: (Date.now() - start) / 1000 };
}

// Both local runners gate the brief before invoking the CLI and share patch collection and cleanup.
function dispatchSandbox(a, env) {
  const endpointRun = a.engine === 'endpoint';
  const endpoint = endpointRun ? a.endpoint : 'minimax';
  const endpointLoader = require('./lib/load-endpoints-env');
  if (endpointRun) {
    env = { ...env };
    const loaded = endpointLoader.loadEndpointsEnv({ env });
    if (loaded.rejected && loaded.endpointSource === 'managed') {
      throw new Refusal(loaded.error || 'endpoints_env_rejected', loaded.reason || 'managed endpoints policy');
    }
  }
  let managedModel = '';
  const info = endpointLoader.inspectManaged();
  if (info && info.present && info.qualified) {
    managedModel = info.entries[`AUTOPILOT_ENDPOINT_${endpoint.toUpperCase()}_MODEL`] || '';
  }
  const model = a.model
    || managedModel
    || (endpointRun ? ENDPOINT_MODELS[endpoint] : 'MiniMax-M3');
  const overrideCheck = endpointLoader.checkEndpointOverrides({
    model: a.model || '',
    endpoint,
  });
  if (overrideCheck.rejected) {
    throw new Refusal(overrideCheck.error || 'endpoint_override_refused', overrideCheck.reason || 'endpoint override policy');
  }
  const engine = { runner: endpointRun ? 'cc-shim' : 'pi', model, endpoint };
  const tier = a.tier.toUpperCase();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model)) throw new Refusal('usage', 'invalid model name');
  const piBin = a['pi-bin'] || 'pi';
  const timeout = Number(a['timeout-s'] || 900);
  if (!Number.isInteger(timeout) || timeout < 60 || timeout > 3600) throw new Refusal('usage', 'timeout-s must be an integer 60-3600');
  const runId = a['run-id'] || `kc-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(runId)) throw new Refusal('usage', 'invalid run id');
  const patchOut = a['patch-out'] || `${a.out}.patch`;
  const parent = env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp';
  const dirs = [];
  const mk = (prefix) => { const d = fs.mkdtempSync(path.join(parent, prefix)); dirs.push(d); return d; };
  try {
    const work = mk('pi-scratch-');
    if (underGitTree(work)) throw new Refusal('sandbox_git', 'sandbox is under a git work tree');
    fs.copyFileSync(a.brief, path.join(work, 'brief.md'));
    const gated = listFiles(work);
    const files = [...gated.keys()].map((f) => path.join(work, f));
    const verdict = gate.check({ ...engine, cwd: work, files, tier, sourceRepo: a['source-repo'], env });
    if (!verdict.allowed) throw new Refusal('cn_gate', verdict.line);
    const base = {
      schema: 'kimi-clean-dispatch/1', lane: a.lane.toLowerCase(), role: a.role, tier,
      engine, needs_non_cn_review: true, review_note: endpointRun ? 'Endpoint output requires review by a non-CN engine.' : PI_NOTE, auto_merge: false, entry: 'from-scratch',
      gate_readback: { allowed: true, family: verdict.family, files_gated: readback(gated), files_sent: readback(gated), sets_equal: true },
    };
    if (a['check-only']) return { code: 0, result: { ...base, mode: 'check-only', sent: false } };

    const before = mk('pi-before-');
    fs.copyFileSync(path.join(work, 'brief.md'), path.join(before, 'brief.md'));
    const sessionDir = mk('pi-session-');
    const r = endpointRun ? runEndpoint(engine, env, work, sessionDir, timeout) : spawnSync(process.execPath, [path.join(__dirname, 'lib', 'pi-rpc-run.js'), '--pi-bin', piBin, '--provider', 'minimax', '--model', model,
      '--cwd', work, '--prompt-file', path.join(work, 'brief.md'), '--session-dir', sessionDir], { cwd: work, env, encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024 });
    const after = listFiles(work);
    const changed = [...new Set([...after.keys(), ...gated.keys()])].filter((f) => !gated.has(f) || !after.has(f) || gated.get(f).sha256 !== after.get(f).sha256).sort();
    const patch = changed.length ? diffDirs(before, work) : '';
    fs.writeFileSync(patchOut, patch, { mode: 0o600 });
    const done = r.status === 0;
    return {
      code: done ? 0 : 1,
      result: {
        ...base, mode: 'dispatch', sent: true, run_id: runId, verdict: done ? 'done' : 'agent_failed',
        ...(endpointRun ? { rounds: r.rounds, duration_s: r.duration_s } : {}),
        reason: done ? engine.runner + ' run completed' : `${engine.runner} run exit ${r.status === null ? `signal ${r.signal}` : r.status}`,
        ok: done, patch: patchOut, patch_sha256: crypto.createHash('sha256').update(patch).digest('hex'), changed_files: changed,
      },
    };
  } finally {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); // each is a literal mkdtemp path created above
  }
}

function dispatch(a, env) {
  entryChecks(a, env);
  if (a.engine === 'pi-minimax' || a.engine === 'endpoint') return dispatchSandbox(a, env);
  const model = a.model || client.brokerConfig('kimi', env).defaultModel;
  client.validateModel(model, 'kimi');
  const timeout = Number(a['timeout-s'] || 900);
  if (!Number.isInteger(timeout) || timeout < 60 || timeout > 3600) throw new Refusal('usage', 'timeout-s must be an integer 60-3600');
  const runId = a['run-id'] || `kc-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(runId)) throw new Refusal('usage', 'invalid run id');
  const patchOut = a['patch-out'] || `${a.out}.patch`;

  const parent = localSandboxWorktreeParent(env.XDG_RUNTIME_DIR || env.TMPDIR || '/tmp');
  const stage = fs.mkdtempSync(path.join(parent, 'kimi-clean-'));
  let scratchDir = '';
  try {
    // (1) gate the fresh sandbox: only the brief, outside every git work tree.
    let work = path.join(stage, 'work');
    if (a['from-scratch']) {
      const root = env.AUTOPILOT_KIMI_BROKER_WORK_ROOT || '/srv/kimi-work';
      work = fs.mkdtempSync(path.join(root, 'scratch-'));
      scratchDir = work;
      if (underGitTree(work)) throw new Refusal('sandbox_git', 'from-scratch sandbox is under a git work tree (never git-init the work root)');
    } else {
      fs.mkdirSync(work, { mode: 0o700 });
    }
    fs.copyFileSync(a.brief, path.join(work, 'brief.md'));
    const gated = listFiles(work);
    const files = [...gated.keys()].map((f) => path.join(work, f));
    const verdict = gate.check({ runner: 'kimi', model, endpoint: 'kimi', cwd: work, files, tier: a.tier.toUpperCase(), sourceRepo: a['source-repo'], env });
    if (!verdict.allowed) throw new Refusal('cn_gate', verdict.line);

    // (2) the send repo: what the broker clones into the shared work root. Same bytes as the gated files, nothing else.
    const send = path.join(stage, 'send');
    fs.mkdirSync(send, { mode: 0o700 });
    if (!SEND_REPO_PREFIX.test(`${fs.realpathSync(send)}/`)) throw new Refusal('send_path', 'send repo path could carry a host or account name; use XDG_RUNTIME_DIR, /dev/shm or /tmp');
    git(send, ['init', '-q', '-b', 'main']);
    for (const f of gated.keys()) fs.copyFileSync(path.join(work, f), path.join(send, f));
    const sent = listFiles(send);
    if (!sameMap(gated, sent)) throw new Refusal('send_set_mismatch', 'send repo files differ from the gated files');
    git(send, ['add', '-A']);
    git(send, ['-c', 'user.name=clean', '-c', 'user.email=clean@invalid', 'commit', '-q', '-m', 'brief']);
    const sentAfterCommit = listFiles(send);
    if (!sameMap(gated, sentAfterCommit)) throw new Refusal('send_set_mismatch', 'send repo changed after commit');
    const base = {
      schema: 'kimi-clean-dispatch/1', lane: a.lane.toLowerCase(), role: a.role, tier: a.tier.toUpperCase(),
      engine: { runner: 'kimi', model }, needs_non_cn_review: true, review_note: a['from-scratch'] ? SCRATCH_NOTE : REVIEW_NOTE, auto_merge: false,
      ...(a['from-scratch'] ? { entry: 'from-scratch' } : {}),
      gate_readback: { allowed: true, family: verdict.family, files_gated: readback(gated), files_sent: readback(sentAfterCommit), sets_equal: true },
    };
    if (a['check-only']) return { code: 0, result: { ...base, mode: 'check-only', sent: false } };

    // (3) broker preflight, then the existing broker run through the group wrapper seam.
    if (client.socketDenied('kimi', env)) throw new Refusal('broker_socket_denied', "run under the socket's group (e.g. sg lanegit -c ...)");
    if (!client.brokerAvailable('kimi', { env })) throw new Refusal('broker_unavailable', 'kimi broker socket missing or quota exhausted');
    const brokerOut = path.join(stage, 'broker.json');
    const cmd = [process.execPath, path.join(__dirname, 'lib', 'cursor-broker-run.js'), send, path.join(work, 'brief.md'), model, String(timeout), runId, brokerOut, 'kimi']
      .map((x) => `'${String(x).replace(/'/g, "'\\''")}'`).join(' ');
    const r = spawnSync(env.AUTOPILOT_KIMI_GROUP_WRAPPER || 'sg', ['lanegit', '-c', cmd], { env, encoding: 'utf8', timeout: (timeout + 60) * 1000, maxBuffer: 16 * 1024 * 1024 });
    let resp = null;
    try { resp = JSON.parse(fs.readFileSync(brokerOut, 'utf8')); } catch { /* no broker result file */ }
    if (resp && resp.verdict !== 'done') {
      try { client.observeQuota('kimi', resp.verdict, resp); } catch { /* quota observation is best effort */ }
    }
    // (4) the returned work stays out of every repo: patch file only, flagged for non-CN review.
    git(send, ['add', '-A']);
    const patch = git(send, ['diff', '--cached', '--binary', 'HEAD']);
    fs.writeFileSync(patchOut, patch, { mode: 0o600 });
    const changed = git(send, ['diff', '--cached', '--name-only', 'HEAD']).split('\n').filter(Boolean);
    const done = r.status === 0 && resp && resp.verdict === 'done';
    return {
      code: done ? 0 : 1,
      result: {
        ...base, mode: 'dispatch', sent: true, run_id: runId, broker_run_id: resp ? resp.run_id : null,
        verdict: resp ? resp.verdict : null, reason: resp ? resp.reason : `broker run exit ${r.status}`,
        ok: Boolean(done), patch: patchOut, patch_sha256: crypto.createHash('sha256').update(patch).digest('hex'), changed_files: changed,
      },
    };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true }); // stage is the mkdtemp path created above
    if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true }); // mkdtemp path under the work root
  }
}

function main(argv, env = process.env) {
  let a;
  try { a = parseArgs(argv); } catch (e) { process.stderr.write(`${e.message}\n`); return 64; }
  try {
    const { code, result } = dispatch(a, env);
    fs.writeFileSync(a.out, `${JSON.stringify(result, null, 1)}\n`, { mode: 0o600 });
    process.stdout.write(`${result.mode} ok=${code === 0} needs_non_cn_review=true files_gated=${result.gate_readback.files_gated.length}\n`);
    process.stderr.write(`${result.review_note}\n`);
    return code;
  } catch (e) {
    process.stderr.write(`${e instanceof Refusal ? e.message : `kimi_clean_refused internal: ${e.message}`}\n`);
    return e instanceof Refusal && e.cls === 'usage' ? 64 : 2;
  }
}
module.exports = { main, entryChecks, underGitTree, parseArgs, sameMap, listFiles, REVIEW_NOTE };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
