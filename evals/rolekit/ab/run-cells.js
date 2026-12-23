#!/usr/bin/env node
'use strict';
// run-cells.js -- role-kit A/B/placebo cell runner. Node built-ins only.
//
// Runs the three-arm comparison over a topics file:
//   none     dispatch-hetero.sh with no --role-kit
//   kit      dispatch-hetero.sh with --role-kit <kit>
//   placebo  dispatch-hetero.sh with --role-kit <placebo>
// Every other dispatch argument (brief path/bytes, --runner, --model, --effort,
// --branch, --base, --timeout 1800) is identical across the three arms.
//
// Layout under --out:
//   freeze.json             topics/kit/placebo/params sha256 written before the first cell
//   prompts/<topic>.json    not written; the brief is read from --briefs (sha verified)
//   cells/<cell>.a<N>.json  one immutable record per attempt (never overwritten)
//   rail-runs/              AUTOPILOT_DISPATCH_RUNS_DIR for the dispatch manifests
//   work/                   per-cell clone / sandbox scratch; deleted after each cell
//   summary.json            seed, counters, stop reason
//
// A valid cell is kept on resume; invalid and infra cells are rerun (same cell,
// next attempt filename), up to MAX_ATTEMPTS attempts in total. Each attempt keeps
// its own reason.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const GROUPS = ['none', 'kit', 'placebo'];
const DEFAULT_MODEL = 'qwen4-a3b';
const DEFAULT_RUNNER = 'local';
const DEFAULT_REPS = 2;
const DEFAULT_PARALLEL = 2;
const SEED = 20261222;
const DISPATCH_TIMEOUT_S = 1800;
const EFFORT = 'medium';
const MAX_ATTEMPTS = 3;
const ACCEPTANCE_TIMEOUT_S_DEFAULT = 300;
const BWRAP_ENV_ALLOW = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];
const CELL_PREFIX = 'ab';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const refusal = (msg) => { const e = new Error(msg); e.refusal = true; return e; };
const safeId = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '-');
const fileSafe = (s) => encodeURIComponent(String(s)).replace(/%/g, '_');

function parseArgs(argv) {
  const o = { model: DEFAULT_MODEL, runner: DEFAULT_RUNNER, reps: DEFAULT_REPS, parallel: DEFAULT_PARALLEL, repo: [] };
  const valued = new Set(['--topics', '--repo', '--briefs', '--dispatch', '--model', '--runner', '--kit', '--placebo', '--reps', '--parallel', '--slot-cmd', '--out']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!valued.has(a)) throw refusal(`unknown option ${a}`);
    if (argv[i + 1] === undefined) throw refusal(`${a} needs a value`);
    const v = argv[i + 1];
    i += 1;
    if (a === '--repo') o.repo.push(v);
    else o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v;
  }
  if (!o.topics) throw refusal('--topics <topics JSON> is required');
  if (!o.briefs) throw refusal('--briefs <dir> is required');
  if (!o.dispatch) throw refusal('--dispatch <absolute path to dispatch-hetero.sh> is required');
  if (!path.isAbsolute(o.dispatch)) throw refusal('--dispatch must be an absolute path');
  if (!o.kit) throw refusal('--kit <dir> is required');
  if (!o.placebo) throw refusal('--placebo <dir> is required');
  if (!o.out) throw refusal('--out <dir> is required');
  if (!o.repo.length) throw refusal('at least one --repo <name=directory> is required');
  o.repos = {};
  for (const item of o.repo) {
    const eq = item.indexOf('=');
    if (eq <= 0 || eq === item.length - 1) throw refusal(`--repo must be <name=directory>: ${item}`);
    const name = item.slice(0, eq);
    const dir = item.slice(eq + 1);
    if (o.repos[name] !== undefined) throw refusal(`duplicate --repo name: ${name}`);
    o.repos[name] = path.resolve(dir);
  }
  delete o.repo;
  o.reps = Number(o.reps);
  if (!Number.isInteger(o.reps) || o.reps < 1) throw refusal('--reps must be a positive integer');
  o.parallel = Number(o.parallel);
  if (!Number.isInteger(o.parallel) || o.parallel < 1) throw refusal('--parallel must be a positive integer');
  if (o.slotCmd !== undefined) {
    let arr;
    try { arr = JSON.parse(o.slotCmd); } catch (e) { throw refusal('--slot-cmd must be a JSON array of strings'); }
    if (!Array.isArray(arr) || arr.length === 0 || !arr.every((x) => typeof x === 'string' && x.length > 0)) throw refusal('--slot-cmd must be a JSON array of non-empty strings');
    o.slotCmd = arr;
  }
  if (typeof o.model !== 'string' || !o.model) throw refusal('--model must be non-empty');
  if (typeof o.runner !== 'string' || !o.runner) throw refusal('--runner must be non-empty');
  return o;
}

function normalizeOptions(opts) {
  const o = { ...opts };
  if (o.slotCmd === undefined && o['slot-cmd'] !== undefined) o.slotCmd = o['slot-cmd'];
  if (o.repos === undefined && Array.isArray(o.repo)) {
    o.repos = {};
    for (const item of o.repo) {
      const eq = item.indexOf('=');
      if (eq <= 0) throw refusal(`--repo must be <name=directory>: ${item}`);
      o.repos[item.slice(0, eq)] = path.resolve(item.slice(eq + 1));
    }
  }
  if (o.slotCmd !== undefined && typeof o.slotCmd === 'string') {
    let arr;
    try { arr = JSON.parse(o.slotCmd); } catch (e) { throw refusal('--slot-cmd must be a JSON array of strings'); }
    if (!Array.isArray(arr) || arr.length === 0 || !arr.every((x) => typeof x === 'string' && x.length > 0)) throw refusal('--slot-cmd must be a JSON array of non-empty strings');
    o.slotCmd = arr;
  }
  o.model = o.model === undefined ? DEFAULT_MODEL : o.model;
  o.runner = o.runner === undefined ? DEFAULT_RUNNER : o.runner;
  o.reps = o.reps === undefined ? DEFAULT_REPS : Number(o.reps);
  o.parallel = o.parallel === undefined ? DEFAULT_PARALLEL : Number(o.parallel);
  if (!Number.isInteger(o.reps) || o.reps < 1) throw refusal('--reps must be a positive integer');
  if (!Number.isInteger(o.parallel) || o.parallel < 1) throw refusal('--parallel must be a positive integer');
  for (const k of ['topics', 'briefs', 'dispatch', 'kit', 'placebo', 'out']) if (!o[k]) throw refusal(`--${k} is required`);
  if (!path.isAbsolute(o.dispatch)) throw refusal('--dispatch must be an absolute path');
  if (!o.repos || typeof o.repos !== 'object' || !Object.keys(o.repos).length) throw refusal('at least one --repo <name=directory> is required');
  o.repos = Object.fromEntries(Object.entries(o.repos).map(([k, v]) => [k, path.resolve(v)]));
  return o;
}

function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

function hashDir(root) {
  const h = crypto.createHash('sha256');
  const visit = (rel) => {
    const dir = path.join(root, rel);
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const r = rel ? path.posix.join(rel, e.name) : e.name;
      const full = path.join(root, r);
      if (e.isSymbolicLink()) { h.update(`L\0${r}\0${fs.readlinkSync(full)}\0`); continue; }
      if (e.isDirectory()) { h.update(`D\0${r}\0`); visit(r); continue; }
      if (e.isFile()) { h.update(`F\0${r}\0`); h.update(fs.readFileSync(full)); h.update('\0'); continue; }
      h.update(`O\0${r}\0`);
    }
  };
  visit('');
  return h.digest('hex');
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function briefRef(topic) {
  const b = topic.brief;
  let p;
  let h;
  if (typeof b === 'string') p = b;
  else if (b && typeof b === 'object') { p = b.path || b.file; h = b.sha256; }
  if (topic.brief_path !== undefined) p = topic.brief_path;
  if (topic.brief_sha256 !== undefined) h = topic.brief_sha256;
  return { path: p, sha256: h };
}

function loadTopics(opts, env) {
  let raw;
  try { raw = fs.readFileSync(opts.topics); } catch (e) { throw refusal(`topics file unreadable: ${e.message}`); }
  const topicsSha = sha256(raw);
  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch (e) { throw refusal(`topics file is not JSON: ${e.message}`); }
  const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.topics) ? parsed.topics : null);
  if (!list) throw refusal('topics JSON must be an array or {topics:[...]}');
  if (!list.length) throw refusal('topics list is empty');
  const briefsDir = path.resolve(opts.briefs);
  const seen = new Set();
  const out = [];
  for (const t of list) {
    if (!t || typeof t !== 'object') throw refusal('topic is not an object');
    for (const k of ['id', 'task_id', 'repo', 'base_sha', 'solution_sha']) {
      if (typeof t[k] !== 'string' || !t[k]) throw refusal(`topic missing ${k}`);
    }
    if (seen.has(t.id)) throw refusal(`duplicate topic id: ${t.id}`);
    seen.add(t.id);
    if (!opts.repos[t.repo]) throw refusal(`topic ${t.id} names unknown repo ${t.repo}`);
    if (!/^[0-9a-fA-F]{7,64}$/.test(t.base_sha) || !/^[0-9a-fA-F]{7,64}$/.test(t.solution_sha)) throw refusal(`topic ${t.id} has a malformed base_sha or solution_sha`);
    if (!Array.isArray(t.test_files) || !t.test_files.every((x) => typeof x === 'string' && x && !path.isAbsolute(x) && !x.split(/[\\/]/).includes('..'))) throw refusal(`topic ${t.id} test_files must be relative paths`);
    if (!Array.isArray(t.acceptance)) throw refusal(`topic ${t.id} acceptance must be an array`);
    const acceptance = t.acceptance.map((a) => {
      if (typeof a === 'string' && a.length) return a;
      if (Array.isArray(a)) {
        if (!a.length || !a.every((x) => typeof x === 'string')) throw refusal(`topic ${t.id} acceptance entry must be a command string`);
        return a.map((x) => `'${x.replace(/'/g, `'\\''`)}'`).join(' ');
      }
      if (a && typeof a === 'object') { const c = a.cmd || a.command || a.run; if (typeof c === 'string' && c.length) return c; }
      throw refusal(`topic ${t.id} acceptance entry must be a command string`);
    });
    const br = briefRef(t);
    if (typeof br.path !== 'string' || !br.path) throw refusal(`topic ${t.id} brief path missing`);
    if (typeof br.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(br.sha256)) throw refusal(`topic ${t.id} brief sha256 missing or malformed`);
    const briefPath = path.isAbsolute(br.path) ? br.path : path.resolve(briefsDir, br.path);
    let bytes;
    try { bytes = fs.readFileSync(briefPath); } catch (e) { throw refusal(`topic ${t.id} brief unreadable: ${briefPath}`); }
    if (sha256(bytes) !== br.sha256) throw refusal(`topic ${t.id} brief sha256 mismatch: ${briefPath}`);
    out.push({
      id: t.id, task_id: t.task_id, repo: t.repo, base_sha: t.base_sha, solution_sha: t.solution_sha,
      test_files: t.test_files.slice(), acceptance, brief_path: briefPath, brief_sha256: br.sha256,
    });
  }
  return { topics: out, topicsSha };
}

function buildSchedule(topics, reps, seed = SEED) {
  const cells = [];
  for (const t of topics) {
    for (let rep = 1; rep <= reps; rep += 1) {
      for (const group of GROUPS) {
        cells.push({
          cell_id: `${t.id}__${group}__r${rep}`,
          topic_id: t.id,
          task_id: t.task_id,
          group,
          rep,
        });
      }
    }
  }
  let s = (Number(seed) >>> 0) || 1;
  const rng = () => {
    s = (s + 0x6D2B79F5) | 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const pool = cells.slice();
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const ordered = [];
  let last = null;
  while (pool.length) {
    const candidates = [];
    for (let i = 0; i < pool.length; i += 1) if (pool[i].topic_id !== last) candidates.push(i);
    let pickIdx;
    if (candidates.length) pickIdx = candidates[Math.floor(rng() * candidates.length)];
    else pickIdx = 0;
    const [c] = pool.splice(pickIdx, 1);
    ordered.push(c);
    last = c.topic_id;
  }
  return ordered.map((c, i) => ({ ...c, order: i }));
}

function lastJsonLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(lines[i]); } catch (e) { /* try earlier line */ }
  }
  return null;
}

function classifyInfra({ result, spawn, manifest }) {
  const status = result && typeof result === 'object' ? result.status : null;
  const mstatus = manifest && typeof manifest === 'object' ? manifest.final_status : null;
  const timedOut = !!(
    (spawn && spawn.timedOut === true) ||
    (result && typeof result === 'object' && result.timed_out === true) ||
    (manifest && typeof manifest === 'object' && manifest.timed_out === true) ||
    status === 'timeout' || status === 'timed_out' ||
    mstatus === 'timeout' || mstatus === 'timed_out'
  );
  const structured = [
    result && (result.error || result.reason),
    manifest && (manifest.error || manifest.reason),
  ].filter((x) => x !== undefined && x !== null && String(x).trim()).map((x) => String(x).trim()).join('\n');
  const raw = !result && spawn ? [spawn.stderr, spawn.stdout].filter(Boolean).join('\n').trim() : '';
  const err = structured || raw;
  const tail = (s) => (s ? `: ${s.slice(0, 300)}` : '');
  if (spawn && spawn.error) {
    const code = spawn.error.code || '';
    if (['ENOENT', 'EACCES', 'ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT'].includes(code)) return `dispatch_unavailable${tail(spawn.error.message)}`;
  }
  if (
    status === 'committed' || mstatus === 'committed' ||
    status === 'no_op' || mstatus === 'no_op' ||
    status === 'verify_failed' || mstatus === 'verify_failed' ||
    timedOut
  ) return null;
  if (status === 'precondition_failed' || mstatus === 'precondition_failed') return `dispatch_precondition_failed${tail(err)}`;
  if (status === 'engine_unavailable' || mstatus === 'engine_unavailable') return `engine_unavailable${tail(err)}`;
  if (['gateway_refused', 'gateway_denied'].includes(status) || ['gateway_refused', 'gateway_denied'].includes(mstatus)) return `gateway_refused${tail(err)}`;
  if (err && /gateway/i.test(err) && /(refus|denied|reject|unauthor|forbidden|\b401\b|\b403\b)/i.test(err)) return `gateway_refused${tail(err)}`;
  if (err && /(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|connection refused|could not connect|unreachable|gateway)/i.test(err)) return `connection_failed${tail(err)}`;
  return null;
}

function findManifest(runsDir, result) {
  if (!runsDir) return null;
  const cands = [];
  if (result && typeof result === 'object') {
    for (const k of ['manifest_path', 'manifest_file', 'manifest']) if (typeof result[k] === 'string' && result[k]) cands.push(result[k]);
  }
  const rid = result && result.run_id;
  if (rid) {
    cands.push(path.join(runsDir, `${safeId(rid)}.manifest.json`));
    cands.push(path.join(runsDir, `${rid}.manifest.json`));
    cands.push(path.join(runsDir, String(rid), 'manifest.json'));
  }
  for (const p of cands) {
    try {
      if (fs.statSync(p).isFile()) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) { /* next candidate */ }
  }
  return null;
}

function runProcess(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = cp.spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    let timer = null;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (e) { /* gone */ } }, opts.timeoutMs);
    }
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (error) => { if (timer) clearTimeout(timer); done({ status: null, signal: null, stdout, stderr, timedOut, error }); });
    child.on('close', (code, signal) => { if (timer) clearTimeout(timer); done({ status: code, signal, stdout, stderr, timedOut, error: null }); });
  });
}

function gitEnv(env) {
  const e = { ...env };
  // A host policy may set GIT_ALLOW_PROTOCOL empty to ban network transports; the
  // per-cell clone/fetch is a local path and must still work.
  delete e.GIT_ALLOW_PROTOCOL;
  return {
    ...e,
    GIT_AUTHOR_NAME: 'rolekit-ab',
    GIT_AUTHOR_EMAIL: ['rolekit-ab', 'x.invalid'].join('@'),
    GIT_COMMITTER_NAME: 'rolekit-ab',
    GIT_COMMITTER_EMAIL: ['rolekit-ab', 'x.invalid'].join('@'),
  };
}

async function git(args, cwd, env) {
  return runProcess('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, env: gitEnv(env), timeoutMs: 120000 });
}

async function restoreSolutionTestFiles(cloneDir, repoDir, solutionSha, testFiles, env) {
  let r = await git(['cat-file', '-e', `${solutionSha}^{commit}`], cloneDir, env);
  if (r.status !== 0) {
    await git(['fetch', '--quiet', '--no-tags', repoDir, solutionSha], cloneDir, env);
    r = await git(['cat-file', '-e', `${solutionSha}^{commit}`], cloneDir, env);
  }
  if (r.status !== 0) {
    await git(['fetch', '--quiet', repoDir, '+refs/heads/*:refs/remotes/ab-src/*'], cloneDir, env);
    r = await git(['cat-file', '-e', `${solutionSha}^{commit}`], cloneDir, env);
  }
  if (r.status !== 0) throw new Error(`solution_sha not available in clone: ${solutionSha}`);
  if (!testFiles.length) return;
  const co = await git(['checkout', solutionSha, '--', ...testFiles], cloneDir, env);
  if (co.status !== 0) throw new Error(`could not restore solution test files: ${(co.stderr || '').trim()}`);
}

async function runAcceptance(ctx, cloneDir, cellDir, topic, env) {
  const home = path.join(cellDir, 'sandbox-home');
  const tmp = path.join(cellDir, 'sandbox-tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  const bwrap = env.ROLEKIT_AB_BWRAP || 'bwrap';
  const timeoutS = Number(env.ROLEKIT_AB_ACCEPTANCE_TIMEOUT_S || ACCEPTANCE_TIMEOUT_S_DEFAULT);
  const timeoutMs = (Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS : ACCEPTANCE_TIMEOUT_S_DEFAULT) * 1000;
  const allow = {};
  for (const k of BWRAP_ENV_ALLOW) if (env[k] !== undefined) allow[k] = env[k];
  if (!allow.PATH) allow.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const commands = [];
  let rc = 0;
  let firstFail = null;
  for (const cmd of topic.acceptance) {
    const bargs = [
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--proc', '/proc',
      '--unshare-net',
      '--unshare-ipc',
      '--unshare-pid',
      '--die-with-parent',
      '--bind', cloneDir, cloneDir,
      '--bind', home, home,
      '--bind', tmp, tmp,
      '--clearenv',
      '--setenv', 'HOME', home,
      '--setenv', 'TMPDIR', tmp,
    ];
    for (const k of Object.keys(allow).sort()) bargs.push('--setenv', k, allow[k]);
    bargs.push('--chdir', cloneDir, '--', '/bin/sh', '-c', cmd);
    const r = await runProcess(bwrap, bargs, { cwd: cloneDir, env, timeoutMs });
    const rec = { cmd, rc: r.timedOut ? 124 : (r.status === null ? 125 : r.status), timed_out: !!r.timedOut };
    if (r.error) rec.error = r.error.message;
    commands.push(rec);
    if (rec.rc !== 0) {
      rc = rec.rc;
      firstFail = rec;
      break;
    }
  }
  return { rc, commands, failed: firstFail };
}

function tokensOf(usage) {
  if (usage === null || usage === undefined) return null;
  if (typeof usage === 'number' && Number.isFinite(usage)) return usage;
  if (typeof usage !== 'object') return null;
  for (const k of ['total_tokens', 'totalTokens', 'total']) if (typeof usage[k] === 'number') return usage[k];
  const keys = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
  let sum = 0;
  let any = false;
  for (const k of keys) if (typeof usage[k] === 'number') { sum += usage[k]; any = true; }
  return any ? sum : null;
}

function writeCellRecord(out, cellId, attempt, rec) {
  const dir = path.join(out, 'cells');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${fileSafe(cellId)}.a${attempt}.json`);
  if (fs.existsSync(target)) throw new Error(`refusing to overwrite existing cell record: ${target}`);
  const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`);
  fs.renameSync(tmp, target);
  return target;
}

function isValidRecord(r) {
  return !!r && r.invalid !== true && r.infra_failure !== true;
}

function loadExistingRecords(out) {
  const dir = path.join(out, 'cells');
  const byCell = new Map();
  const all = [];
  if (!fs.existsSync(dir)) return { byCell, all };
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    let rec;
    try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { continue; }
    if (!rec || typeof rec.cell_id !== 'string') continue;
    all.push(rec);
    if (!byCell.has(rec.cell_id)) byCell.set(rec.cell_id, []);
    byCell.get(rec.cell_id).push(rec);
  }
  return { byCell, all };
}

async function runAttempt(ctx, cell, topic) {
  const t0 = Date.now();
  const attempt = cell.attempt;
  const rec = {
    schema: 1,
    cell_id: cell.cell_id,
    topic_id: cell.topic_id,
    task_id: cell.task_id,
    group: cell.group,
    rep: cell.rep,
    order: cell.order,
    attempt,
    seed: SEED,
    run_id: null,
    final_status: null,
    commit: null,
    acceptance_rc: null,
    passed: false,
    role_kit: null,
    expected_role_kit: cell.group === 'none' ? null : null,
    kit_loaded: false,
    duration_ms: null,
    duration_s: null,
    usage: null,
    tokens: null,
    timed_out: false,
    infra_failure: false,
    infra_reason: null,
    invalid: false,
    invalid_reason: null,
    reason: null,
    acceptance: [],
    started_at: new Date(t0).toISOString(),
  };
  const cellDir = path.join(ctx.out, 'work', `${fileSafe(cell.cell_id)}-a${attempt}`);
  const cloneDir = path.join(cellDir, 'repo');
  let recordWritten = false;
  const finish = (target) => {
    rec.duration_ms = Date.now() - t0;
    rec.duration_s = Math.round(rec.duration_ms) / 1000;
    if (!rec.reason) rec.reason = rec.infra_reason || rec.invalid_reason || null;
    if (!recordWritten) {
      writeCellRecord(ctx.out, cell.cell_id, attempt, rec);
      recordWritten = true;
    }
  };
  try {
    fs.mkdirSync(cellDir, { recursive: true });
    const repoDir = ctx.opts.repos[topic.repo];
    if (!repoDir) throw new Error(`unknown repo mapping: ${topic.repo}`);

    rec.expected_role_kit = cell.group === 'none' ? null
      : sha256(fs.readFileSync(path.join(cell.group === 'kit' ? ctx.opts.kit : ctx.opts.placebo, 'role.md')));

    const clone = await runProcess('git', ['-c', 'protocol.file.allow=always', 'clone', '--quiet', '--no-hardlinks', repoDir, cloneDir], { env: gitEnv(ctx.env), timeoutMs: 120000 });
    if (clone.status !== 0) throw new Error(`git clone failed: ${(clone.stderr || clone.error && clone.error.message || '').trim()}`);
    let co = await git(['checkout', '--quiet', '-B', 'ab-base', topic.base_sha], cloneDir, ctx.env);
    if (co.status !== 0) {
      await git(['fetch', '--quiet', '--no-tags', repoDir, topic.base_sha], cloneDir, ctx.env);
      co = await git(['checkout', '--quiet', '-B', 'ab-base', topic.base_sha], cloneDir, ctx.env);
    }
    if (co.status !== 0) throw new Error(`base_sha checkout failed: ${(co.stderr || '').trim()}`);

    const args = [
      '--runner', ctx.opts.runner,
      '--model', ctx.opts.model,
      '--effort', EFFORT,
      '--prompt-file', topic.brief_path,
      '--branch', `${CELL_PREFIX}/cell`,
      '--base', 'ab-base',
      '--timeout', String(DISPATCH_TIMEOUT_S),
      '--no-verify-tip',
    ];
    if (cell.group === 'kit') args.push('--role-kit', path.resolve(ctx.opts.kit));
    else if (cell.group === 'placebo') args.push('--role-kit', path.resolve(ctx.opts.placebo));
    args.push('--no-campaign');

    const runsDir = path.join(ctx.out, 'rail-runs');
    const cellTmp = path.join(cellDir, 'tmp');
    fs.mkdirSync(cellTmp, { recursive: true });
    const dispatchEnv = { ...ctx.env, AUTOPILOT_DISPATCH_RUNS_DIR: runsDir, DISPATCH_QUIET: '1', TMPDIR: cellTmp };
    const dres = await runProcess(ctx.opts.dispatch, args, {
      cwd: cloneDir,
      env: dispatchEnv,
      timeoutMs: (DISPATCH_TIMEOUT_S + 120) * 1000,
    });
    const result = lastJsonLine(dres.stdout);
    const manifest = findManifest(runsDir, result);
    const manifestRecord = manifest && typeof manifest === 'object' ? manifest : null;
    const finalStatus = (manifestRecord && manifestRecord.final_status) || (result && (result.final_status || result.status))
      || (dres.timedOut ? 'timeout' : (dres.error ? 'failure' : 'missing_result'));
    const timedOut = dres.timedOut === true || !!(result && result.timed_out === true) || !!(manifestRecord && manifestRecord.timed_out === true)
      || finalStatus === 'timeout' || finalStatus === 'timed_out';
    const commit = result && typeof result.commit === 'string' && result.commit ? result.commit : null;
    const runId = (result && result.run_id) || (manifestRecord && manifestRecord.run_id) || null;
    const usage = (manifestRecord && manifestRecord.usage !== undefined ? manifestRecord.usage : (result && result.usage !== undefined ? result.usage : null));

    rec.run_id = runId;
    rec.final_status = finalStatus;
    rec.commit = commit;
    rec.timed_out = timedOut;
    rec.usage = usage === undefined ? null : usage;
    rec.tokens = tokensOf(rec.usage);

    const infra = classifyInfra({ result, spawn: dres, manifest: manifestRecord });
    if (infra) {
      rec.infra_failure = true;
      rec.infra_reason = infra;
      rec.reason = infra;
      rec.kit_loaded = false;
      finish();
      return rec;
    }

    const rkRaw = manifestRecord && manifestRecord.role_kit !== undefined ? manifestRecord.role_kit : null;
    let rkSha = null;
    if (rkRaw && typeof rkRaw === 'object' && typeof rkRaw.role_md_sha256 === 'string') rkSha = rkRaw.role_md_sha256;
    else if (typeof rkRaw === 'string') rkSha = rkRaw;
    rec.role_kit = rkSha;

    if (!manifestRecord) {
      rec.kit_loaded = false;
      rec.invalid = true;
      rec.invalid_reason = 'missing_kit_record';
    } else if (cell.group === 'none') {
      if (rkRaw) {
        rec.kit_loaded = false;
        rec.invalid = true;
        rec.invalid_reason = 'unexpected_role_kit';
      } else {
        rec.kit_loaded = true;
        rec.role_kit = null;
      }
    } else if (!rkRaw) {
      rec.kit_loaded = false;
      rec.invalid = true;
      rec.invalid_reason = 'missing_kit_record';
    } else if (rkSha === rec.expected_role_kit) {
      rec.kit_loaded = true;
    } else {
      rec.kit_loaded = false;
      rec.invalid = true;
      rec.invalid_reason = 'role_kit_sha_mismatch';
    }
    if (rec.invalid) {
      finish();
      return rec;
    }

    if (commit) {
      const exists = await git(['cat-file', '-e', `${commit}^{commit}`], cloneDir, ctx.env);
      if (exists.status === 0) {
        const checkout = await git(['checkout', '--quiet', '--detach', commit], cloneDir, ctx.env);
        if (checkout.status !== 0) {
          rec.acceptance_rc = 1;
          rec.acceptance = [{ cmd: null, rc: 1, error: `engine commit checkout failed: ${(checkout.stderr || '').trim()}` }];
          finish();
          return rec;
        }
      } else {
        rec.acceptance_rc = 1;
        rec.acceptance = [{ cmd: null, rc: 1, error: `engine commit unavailable: ${commit}` }];
        finish();
        return rec;
      }
    }

    let restoreError = null;
    try {
      await restoreSolutionTestFiles(cloneDir, repoDir, topic.solution_sha, topic.test_files, ctx.env);
    } catch (e) {
      restoreError = e.message;
    }
    if (restoreError) {
      rec.acceptance_rc = 1;
      rec.acceptance = [{ cmd: null, rc: 1, error: restoreError }];
      finish();
      return rec;
    }

    const acc = await runAcceptance(ctx, cloneDir, cellDir, topic, ctx.env);
    rec.acceptance_rc = acc.rc;
    rec.acceptance = acc.commands;
    if (acc.failed && acc.failed.error) rec.acceptance_error = acc.failed.error;
    const engineOk = finalStatus === 'committed';
    rec.passed = engineOk && acc.rc === 0;
    if (!rec.passed && !rec.reason) {
      if (timedOut) rec.reason = 'timeout';
      else if (!engineOk) rec.reason = finalStatus;
      else rec.reason = acc.rc === 0 ? 'engine_not_committed' : 'acceptance_failed';
    }
    finish();
    return rec;
  } catch (e) {
    rec.infra_failure = true;
    rec.infra_reason = `setup_failed: ${(e && e.message ? e.message : String(e)).slice(0, 500)}`;
    rec.reason = rec.infra_reason;
    finish();
    return rec;
  } finally {
    try { fs.rmSync(cellDir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }
}

function freezeInfo(opts, topicsSha, kitSha, placeboSha, dispatchSha) {
  const params = {
    model: opts.model,
    runner: opts.runner,
    reps: opts.reps,
    parallel: opts.parallel,
    timeout_seconds: DISPATCH_TIMEOUT_S,
    effort: EFFORT,
    seed: SEED,
    dispatch_path: path.resolve(opts.dispatch),
    dispatch_sha256: dispatchSha,
    briefs_dir: path.resolve(opts.briefs),
    repos: Object.fromEntries(Object.entries(opts.repos).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    slot_cmd: opts.slotCmd || null,
  };
  return {
    schema: 1,
    seed: SEED,
    topics_sha256: topicsSha,
    kit_sha256: kitSha,
    placebo_sha256: placeboSha,
    params_sha256: sha256(canonicalJson(params)),
    params,
  };
}

function checkFreeze(file, current) {
  if (fs.existsSync(file)) {
    let old;
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw refusal(`freeze.json unreadable: ${file}`); }
    const fields = ['topics_sha256', 'kit_sha256', 'placebo_sha256', 'params_sha256'];
    const diff = fields.filter((k) => old[k] !== current[k]);
    if (diff.length) throw refusal(`freeze mismatch (${diff.join(', ')}): refusing to resume ${path.dirname(file)}`);
    return false;
  }
  writeJsonAtomic(file, current);
  return true;
}

async function runCells(rawOpts, env = process.env) {
  const opts = normalizeOptions(rawOpts);
  const out = path.resolve(opts.out);
  let kitStat;
  let placeboStat;
  try { kitStat = fs.statSync(opts.kit); } catch (e) { throw refusal(`--kit directory missing: ${opts.kit}`); }
  try { placeboStat = fs.statSync(opts.placebo); } catch (e) { throw refusal(`--placebo directory missing: ${opts.placebo}`); }
  if (!kitStat.isDirectory() || !placeboStat.isDirectory()) throw refusal('--kit and --placebo must be directories');
  for (const k of [opts.kit, opts.placebo]) {
    if (!fs.existsSync(path.join(k, 'role.md'))) throw refusal(`role.md missing in ${k}`);
  }
  let dispatchStat;
  try { dispatchStat = fs.statSync(opts.dispatch); } catch (e) { throw refusal(`--dispatch not found: ${opts.dispatch}`); }
  if (!dispatchStat.isFile()) throw refusal(`--dispatch is not a file: ${opts.dispatch}`);
  for (const [name, dir] of Object.entries(opts.repos)) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw refusal(`--repo ${name} directory missing: ${dir}`);
  }

  const { topics, topicsSha } = loadTopics(opts, env);
  const kitSha = hashDir(opts.kit);
  const placeboSha = hashDir(opts.placebo);
  const dispatchSha = sha256(fs.readFileSync(opts.dispatch));
  const freeze = freezeInfo(opts, topicsSha, kitSha, placeboSha, dispatchSha);

  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(path.join(out, 'cells'), { recursive: true });
  fs.mkdirSync(path.join(out, 'rail-runs'), { recursive: true });
  fs.mkdirSync(path.join(out, 'work'), { recursive: true });
  const freezeFile = path.join(out, 'freeze.json');
  checkFreeze(freezeFile, freeze);

  const topicById = new Map(topics.map((t) => [t.id, t]));
  const schedule = buildSchedule(topics, opts.reps, SEED);
  const existing = loadExistingRecords(out);
  const pending = [];
  let skippedValid = 0;
  let exhausted = 0;
  for (const c of schedule) {
    const recs = existing.byCell.get(c.cell_id) || [];
    if (recs.some(isValidRecord)) { skippedValid += 1; continue; }
    const maxAttempt = recs.reduce((m, r) => Math.max(m, Number(r.attempt) || 0), 0);
    if (recs.length >= MAX_ATTEMPTS || maxAttempt >= MAX_ATTEMPTS) { exhausted += 1; continue; }
    pending.push({ ...c, attempt: maxAttempt + 1 });
  }

  const ctx = {
    opts, out, env,
    topicById,
  };
  const summary = {
    seed: SEED,
    freeze_sha256: sha256(fs.readFileSync(freezeFile)),
    scheduled: schedule.length,
    pending: pending.length,
    ran: 0,
    skipped_valid: skippedValid,
    exhausted,
    stopped: null,
    cells_dir: path.join(out, 'cells'),
  };

  let nextIndex = 0;
  let stop = null;
  const worker = async () => {
    while (!stop) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= pending.length) return;
      const cell = pending[idx];
      const topic = topicById.get(cell.topic_id);
      if (opts.slotCmd) {
        const sr = await runProcess(opts.slotCmd[0], opts.slotCmd.slice(1), {
          cwd: out, env, timeoutMs: (DISPATCH_TIMEOUT_S + 120) * 1000,
        });
        if (sr.status !== 0) {
          stop = { kind: 'slot', cell_id: cell.cell_id, rc: sr.timedOut ? 124 : sr.status };
          return;
        }
      }
      await runAttempt(ctx, cell, topic);
      summary.ran += 1;
    }
  };
  const nWorkers = Math.max(1, Math.min(opts.parallel, pending.length || 1));
  await Promise.all(Array.from({ length: nWorkers }, () => worker()));
  if (stop) summary.stopped = stop;
  const latest = loadExistingRecords(out);
  let validFinal = 0;
  for (const [, recs] of latest.byCell) if (recs.some(isValidRecord)) validFinal += 1;
  summary.valid_cells = validFinal;
  writeJsonAtomic(path.join(out, 'summary.json'), summary);
  return summary;
}

module.exports = {
  GROUPS, SEED, DISPATCH_TIMEOUT_S, EFFORT, MAX_ATTEMPTS, DEFAULT_MODEL, DEFAULT_RUNNER, DEFAULT_REPS, DEFAULT_PARALLEL,
  parseArgs, normalizeOptions, buildSchedule, loadTopics, hashDir, canonicalJson, sha256,
  classifyInfra, lastJsonLine, runProcess, restoreSolutionTestFiles, runAcceptance, runCells,
  isValidRecord, loadExistingRecords, fileSafe, freezeInfo,
};

if (require.main === module) {
  (async () => {
    try {
      const opts = parseArgs(process.argv.slice(2));
      const summary = await runCells(opts, process.env);
      process.stdout.write(`${JSON.stringify({ ok: true, summary })}\n`);
    } catch (e) {
      const msg = e && e.refusal ? e.message : (e && e.stack ? e.stack : String(e));
      process.stderr.write(`run-cells: ${msg}\n`);
      process.exit(e && e.refusal ? 2 : 1);
    }
  })();
}
