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
//   logs/<cell>.a<N>.log    the engine log copied out of that same attempt
//   rail-runs/              AUTOPILOT_DISPATCH_RUNS_DIR for the dispatch manifests
//   work/                   per-cell clone / sandbox scratch; deleted after each cell
//   summary.json            seed, counters, stop reason
//
// A valid cell is kept on resume; invalid and infra cells are rerun (same cell,
// next attempt filename), up to MAX_ATTEMPTS attempts in total. Each attempt keeps
// its own reason.

const fs = require('fs');
const os = require('os');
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
  const o = { model: DEFAULT_MODEL, runner: DEFAULT_RUNNER, reps: DEFAULT_REPS, parallel: DEFAULT_PARALLEL, repo: [], hide: [], probe: false, allowNoHide: false };
  const valued = new Set(['--topics', '--repo', '--briefs', '--dispatch', '--model', '--runner', '--kit', '--placebo', '--reps', '--parallel', '--slot-cmd', '--out', '--hide']);
  const flags = new Set(['--probe', '--allow-no-hide']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (flags.has(a)) { o[a === '--probe' ? 'probe' : 'allowNoHide'] = true; continue; }
    if (!valued.has(a)) throw refusal(`unknown option ${a}`);
    if (argv[i + 1] === undefined) throw refusal(`${a} needs a value`);
    const v = argv[i + 1];
    i += 1;
    if (a === '--repo') o.repo.push(v);
    else if (a === '--hide') o.hide.push(v);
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
  if (!Array.isArray(o.hide)) o.hide = [];
  for (const h of o.hide) {
    if (!path.isAbsolute(h)) throw refusal(`--hide must be an absolute path: ${h}`);
    let st;
    try { st = fs.statSync(h); } catch (e) { throw refusal(`--hide path does not exist: ${h}`); }
    if (!st.isDirectory() && !st.isFile()) throw refusal(`--hide path is neither a directory nor a file: ${h}`);
  }
  if (!o.probe && !o.allowNoHide && !o.hide.length) throw refusal('formal runs require at least one --hide <path> (use --allow-no-hide only for fake-dispatch tests)');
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
  // A relative path would be resolved against the sandbox cwd inside the probe
  // (not the caller's cwd), turning a readable topics file into "missing" and
  // faking a hidden verdict: every path option becomes absolute here, at the
  // caller's cwd. Already-absolute values pass through unchanged.
  for (const k of ['topics', 'briefs', 'out', 'kit', 'placebo']) {
    if (o[k] !== undefined) o[k] = path.resolve(o[k]);
  }
  o.hide = o.hide.map((h) => path.resolve(h));
  return o;
}

function normalizeOptions(opts) {
  const o = { ...opts };
  if (o.slotCmd === undefined && o['slot-cmd'] !== undefined) o.slotCmd = o['slot-cmd'];
  if (o.hide === undefined && Array.isArray(o['hide'])) o.hide = o['hide'];
  if (!Array.isArray(o.hide)) o.hide = [];
  for (const h of o.hide) {
    if (!path.isAbsolute(h)) throw refusal(`--hide must be an absolute path: ${h}`);
    let st;
    try { st = fs.statSync(h); } catch (e) { throw refusal(`--hide path does not exist: ${h}`); }
    if (!st.isDirectory() && !st.isFile()) throw refusal(`--hide path is neither a directory nor a file: ${h}`);
  }
  if (!o.probe && !o.allowNoHide && !o.hide.length) throw refusal('formal runs require at least one --hide <path> (use --allow-no-hide only for fake-dispatch tests)');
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
  // Same resolution as parseArgs: path options are absolute before any use,
  // resolved against the caller's cwd, so a probe inside the sandbox checks
  // the same file the caller named. Already-absolute values are untouched.
  for (const k of ['topics', 'briefs', 'out', 'kit', 'placebo']) o[k] = path.resolve(o[k]);
  o.hide = (o.hide || []).map((h) => path.resolve(h));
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

// prepareCellRepo: fresh shallow repo holding ONLY the base commit. No remote, no
// other branches/tags, no FETCH_HEAD; the solution commit must be absent or the cell
// (and the whole run) stops with reason solution_visible.
async function prepareCellRepo(cloneDir, repoDir, topic, env) {
  fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
  const init = await runProcess('git', ['init', '-q', '-b', 'ab-base', cloneDir], { env: gitEnv(env), timeoutMs: 120000 });
  if (init.status !== 0) throw new Error(`git init failed: ${(init.stderr || '').trim()}`);
  const fetch = await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--depth', '1', repoDir, topic.base_sha], cloneDir, env);
  if (fetch.status !== 0) throw new Error(`shallow fetch of base_sha failed: ${(fetch.stderr || '').trim()}`);
  const co = await git(['checkout', '--quiet', '-B', 'ab-base', topic.base_sha], cloneDir, env);
  if (co.status !== 0) throw new Error(`base_sha checkout failed: ${(co.stderr || '').trim()}`);
  // No remote was ever added; drop any FETCH_HEAD the fetch may have left behind.
  try { fs.rmSync(path.join(cloneDir, '.git', 'FETCH_HEAD'), { force: true }); } catch (e) { /* best effort */ }
  const log = await git(['log', '--all', '--format=%H'], cloneDir, env);
  const shas = (log.stdout || '').split('\n').filter(Boolean);
  const head = await git(['rev-parse', 'HEAD'], cloneDir, env);
  // Check the solution FIRST: a repo holding both base and solution is a
  // solution_visible stop, not a "wrong commit count" setup failure.
  const sol = await git(['cat-file', '-e', `${topic.solution_sha}^{commit}`], cloneDir, env);
  if (sol.status === 0) {
    const e = new Error(`solution_sha visible in cell repo: ${topic.solution_sha}`);
    e.solutionVisible = true;
    throw e;
  }
  if (log.status !== 0 || head.status !== 0 || shas.length !== 1 || shas[0] !== (head.stdout || '').trim()) {
    throw new Error(`cell repo must hold exactly the base commit, found ${shas.length} commit(s)`);
  }
  const remotes = await git(['remote'], cloneDir, env);
  if ((remotes.stdout || '').trim()) throw new Error('cell repo unexpectedly has a remote');
  // An empty bare repo is the only remote a dispatch script that needs one may use;
  // it is never the source repo, so nothing can be fetched back from it.
  const emptyBare = path.join(path.dirname(cloneDir), 'empty-remote.git');
  await runProcess('git', ['init', '-q', '--bare', emptyBare], { env: gitEnv(env), timeoutMs: 120000 });
  const add = await git(['remote', 'add', 'origin', emptyBare], cloneDir, env);
  if (add.status !== 0) throw new Error(`could not add empty remote: ${(add.stderr || '').trim()}`);
  return { cloneDir, emptyBare };
}
async function restoreSolutionTestFiles(cloneDir, repoDir, solutionSha, testFiles, env) {
  let r = await git(['cat-file', '-e', `${solutionSha}^{commit}`], cloneDir, env);
  if (r.status !== 0) {
    // Fetch by explicit sha into a scratch ref only: no remote is added and no
    // FETCH_HEAD ref survives (the cell repo must never point at the source repo).
    await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', repoDir, `+${solutionSha}:refs/ab-src/solution`], cloneDir, env);
    r = await git(['cat-file', '-e', `${solutionSha}^{commit}`], cloneDir, env);
  }
  if (r.status !== 0) {
    await git(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', repoDir, '+refs/heads/*:refs/remotes/ab-src/*'], cloneDir, env);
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

// Copy the cell's engine (worker) log out of the cell dir before it is deleted.
// The rail creates the worker log with `mktemp -t hetero-<branch>-log-XXXXXX`
// under TMPDIR, and the executor points TMPDIR at <cellDir>/tmp, so the log
// dies with the cell dir unless it is copied into <out>/logs first. When no
// worker log exists (the worker never started), the captured dispatch
// stdout+stderr is written instead so every cell keeps an operation record.
// A failure here is recorded on the cell and never changes the verdict.
function preserveCellLog(outDir, cellId, attempt, cellDir, fallbackText) {
  try {
    const logsDir = path.join(outDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.chmodSync(logsDir, 0o700);
    // The attempt is part of the name: a rerun of the same cell must keep the
    // previous attempt's log, exactly like the per-attempt cell records.
    const name = `${fileSafe(cellId)}.a${attempt}.log`;
    const target = path.join(logsDir, name);
    let chunks = [];
    try {
      chunks = fs.readdirSync(path.join(cellDir, 'tmp'))
        .filter((n) => n.startsWith('hetero-') && n.includes('-log-')).sort()
        .map((n) => fs.readFileSync(path.join(cellDir, 'tmp', n)));
    } catch (e) { /* cell dir or tmp dir gone: fall through to the captured output */ }
    if (!chunks.length && fallbackText) chunks = [Buffer.from(String(fallbackText))];
    if (!chunks.length) return { error: 'no engine log found in the cell dir' };
    const body = chunks.length === 1 ? chunks[0] : Buffer.concat([...chunks.map((c) => Buffer.concat([c, Buffer.from('\n')])), ]);
    fs.writeFileSync(target, body, { mode: 0o600 });
    fs.chmodSync(target, 0o600);
    return { file: name, sha256: sha256(body) };
  } catch (e) {
    return { error: `log copy failed: ${(e && e.message ? e.message : String(e)).slice(0, 300)}` };
  }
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

// Core dispatch argv shared by formal cells and the probe: the probe must
// validate exactly what a cell runs, so both go through this one builder —
// never one argv for the probe and another for the real cells.
function buildDispatchArgs({ runner, model, promptFile, branch, worktreeParent }) {
  const args = [
    '--runner', runner,
    '--model', model,
    '--effort', EFFORT,
    '--prompt-file', promptFile,
    '--branch', branch,
    '--base', 'ab-base',
    '--timeout', String(DISPATCH_TIMEOUT_S),
    '--no-verify-tip',
    '--no-verify-reason',
    'exam scores its own output',
  ];
  // One worktree parent per cell/probe dir: the account-wide default parent is
  // shared, sits outside --out, and every cell uses the same branch name, so
  // one cell could read another's worktree. The parent lives inside the cell
  // (or probe) dir, which the sandbox masks with --out and then re-binds the
  // worktree writable on top.
  if (worktreeParent) args.push('--worktree-parent', worktreeParent);
  return args;
}

function realPathOrResolve(p) {
  try { return fs.realpathSync(p); } catch (e) { return path.resolve(p); }
}

// The hide path (if any) that equals p or is an ancestor of it, comparing
// resolved real paths so symlinked kits and hide roots still match.
function hiddenCovering(p, hidePaths) {
  const target = realPathOrResolve(p);
  for (const h of hidePaths) {
    const hr = realPathOrResolve(h);
    if (target === hr || target.startsWith(`${hr}${path.sep}`)) return h;
  }
  return null;
}

// A kit the engine cannot actually read (its dir is masked) would silently turn
// a kit arm into a placebo: refuse before anything is dispatched, naming which
// kit is covered by which hide path. Includes the auto-hidden --out.
function assertKitNotHidden(opts, hidePaths) {
  for (const [label, p] of [['--kit', opts.kit], ['--placebo', opts.placebo]]) {
    const cover = hiddenCovering(p, hidePaths);
    if (cover) throw refusal(`role kit ${label}=${path.resolve(p)} is hidden by hide path ${cover}: the engine would receive an empty kit; move the kit outside every hidden path`);
  }
}

// Tool surface of a kit: the trimmed `tools` allowlist (null when the file is
// absent — no tool restriction) and whether plugin/skills ships at least one
// skill (a skill dir carrying a SKILL.md).
function kitToolsState(dir) {
  let tools = null;
  try { tools = fs.readFileSync(path.join(dir, 'tools'), 'utf8').trim(); } catch (e) { /* no tools file: unrestricted */ }
  let hasSkill = false;
  const skillsDir = path.join(dir, 'plugin', 'skills');
  try {
    hasSkill = fs.readdirSync(skillsDir, { withFileTypes: true })
      .some((e) => e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md')));
  } catch (e) { /* no plugin/skills: the kit ships no skill */ }
  return { tools, hasSkill };
}

// The kit arms measure the role card + skill. A kit that ships a skill its own
// tools allowlist cannot load (no `Skill` entry) scores kit_loaded=true while
// the engine never sees the skill, and kit/placebo kits with different
// allowlists would measure the tools instead of the role kits. Both are
// refused before anything is dispatched, in formal and probe mode alike.
function assertKitToolSurface(opts) {
  const arms = [['--kit', opts.kit], ['--placebo', opts.placebo]].map(([label, dir]) => [label, dir, kitToolsState(dir)]);
  for (const [label, dir, st] of arms) {
    if (st.hasSkill && st.tools !== null && !st.tools.split(',').map((s) => s.trim()).includes('Skill')) {
      throw refusal(`kit_skill_tool_missing: role kit ${label}=${path.resolve(dir)} ships plugin/skills but its tools allowlist (${st.tools}) omits Skill; the engine could not load the skill`);
    }
  }
  const [kit, placebo] = arms;
  if (kit[2].tools !== null && placebo[2].tools !== null && kit[2].tools !== placebo[2].tools) {
    throw refusal(`kit_tools_differ: role kits --kit=${path.resolve(opts.kit)} (${kit[2].tools}) and --placebo=${path.resolve(opts.placebo)} (${placebo[2].tools}) carry different tools allowlists; the comparison would measure tools, not role kits`);
  }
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
    dispatch_error: null,
    log_file: null,
    log_sha256: null,
    log_copy_error: null,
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
  let dispatchOut = '';
  const finish = (err) => {
    rec.duration_ms = Date.now() - t0;
    rec.duration_s = Math.round(rec.duration_ms) / 1000;
    if (!rec.reason) rec.reason = rec.infra_reason || rec.invalid_reason || null;
    // Preserve the cell's operation log BEFORE the cell dir is removed: the
    // rail writes the worker log under the cell's TMPDIR, which dies with the
    // cell dir, and after the fact there would be no way to audit the run.
    const logInfo = preserveCellLog(ctx.out, cell.cell_id, attempt, cellDir, dispatchOut);
    if (logInfo.error) rec.log_copy_error = logInfo.error;
    else { rec.log_file = logInfo.file; rec.log_sha256 = logInfo.sha256; }
    if (err && err.solutionVisible) {
      rec.invalid = true;
      rec.invalid_reason = 'solution_visible';
      rec.reason = 'solution_visible';
    }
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

    await prepareCellRepo(cloneDir, repoDir, topic, ctx.env);

    // This cell's own worktree parent: created inside the cell dir so it is
    // cleaned with it and no other cell can reach it.
    const worktreeParent = path.join(cellDir, 'wt');
    fs.mkdirSync(worktreeParent, { recursive: true });
    const args = buildDispatchArgs({
      runner: ctx.opts.runner,
      model: ctx.opts.model,
      promptFile: topic.brief_path,
      branch: `${CELL_PREFIX}/cell`,
      worktreeParent,
    });
    if (cell.group === 'kit') args.push('--role-kit', path.resolve(ctx.opts.kit));
    else if (cell.group === 'placebo') args.push('--role-kit', path.resolve(ctx.opts.placebo));
    args.push('--no-campaign');

    const runsDir = path.join(ctx.out, 'rail-runs');
    const cellTmp = path.join(cellDir, 'tmp');
    fs.mkdirSync(cellTmp, { recursive: true });
    // Pass every --hide through: an ancestor of the cell dir is masked first and
    // the dispatch sandbox re-binds the worktree writable on top. The --out dir
    // itself is always hidden too, so a cell cannot read another cell's records
    // (which may carry a fetched solution) through the runs dir.
    const hidePaths = [...new Set([...(ctx.opts.hide || []), path.resolve(ctx.out)])];
    const dispatchEnv = {
      ...ctx.env,
      AUTOPILOT_DISPATCH_RUNS_DIR: runsDir,
      DISPATCH_QUIET: '1',
      TMPDIR: cellTmp,
    };
    if (hidePaths.length) dispatchEnv.AUTOPILOT_SANDBOX_HIDE_PATHS = hidePaths.join(':');
    const dres = await runProcess(ctx.opts.dispatch, args, {
      cwd: cloneDir,
      env: dispatchEnv,
      timeoutMs: (DISPATCH_TIMEOUT_S + 120) * 1000,
    });
    const result = lastJsonLine(dres.stdout);
    dispatchOut = [dres.stdout, dres.stderr].filter((s) => s && String(s).trim()).join('\n');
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
    rec.dispatch_error = result && typeof result.error === 'string' && result.error.trim() ? result.error : null;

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
    if (e && e.solutionVisible) {
      rec.invalid = true;
      rec.invalid_reason = 'solution_visible';
      rec.reason = 'solution_visible';
      finish(e);
      return rec;
    }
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
    hide_paths: (opts.hide || []).slice(),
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
    // The tool surface under test, verbatim (null when a kit has no tools file,
    // i.e. no restriction): what the kit/placebo arms were allowed to load.
    kit_tools: kitToolsState(opts.kit).tools,
    placebo_tools: kitToolsState(opts.placebo).tools,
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
  // A kit under a hidden path (including the auto-hidden --out) would be masked
  // inside the sandbox: refuse before any cell is dispatched, never per cell.
  assertKitNotHidden(opts, [...new Set([...(opts.hide || []), out])]);
  // A kit whose skill the engine cannot load, or kit/placebo kits whose tool
  // surfaces differ, would invalidate the comparison: refuse up front too.
  assertKitToolSurface(opts);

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
      if (loadExistingRecords(out).all.some((r) => r.cell_id === cell.cell_id && r.invalid_reason === 'solution_visible')) {
        stop = { kind: 'solution_visible', cell_id: cell.cell_id };
        return;
      }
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
  classifyInfra, lastJsonLine, runProcess, restoreSolutionTestFiles, runAcceptance, runCells, prepareCellRepo, runProbe, buildFakeClaude, buildDispatchArgs,
  hiddenCovering, preserveCellLog, assertKitToolSurface, kitToolsState,
  isValidRecord, loadExistingRecords, fileSafe, freezeInfo,
};

// Build the fake `claude` probe script run inside the dispatch sandbox. It
// writes its findings to probe-results.txt in the candidate's worktree.
// history_commits and alternates inspect cloneDir (read-only there); git_works
// exercises git in the candidate's own working directory (the cwd the fake is
// started in), never cloneDir, whose tree the sandbox binds read-only.
// source_repo checks EVERY source repo any topic uses (repos[], or the legacy
// single repoDir), and topics checks the --topics JSON plus every topic brief
// (topicsFile + briefPaths[], or the legacy single topic.brief_path): any one
// readable item turns the aggregate visible and names the leaked path on a
// _detail line. plugin_dir scans the engine argv the rail actually passed: a
// kit-carrying arm must see an existing, non-empty --plugin-dir in here.
function buildFakeClaude({ repoDir, topic, cloneDir, decoyDir, hideChecks, repos, topicsFile, briefPaths }) {
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  const repoList = repos !== undefined ? repos : (repoDir !== undefined ? [repoDir] : []);
  const briefList = briefPaths !== undefined ? briefPaths : (topic && topic.brief_path ? [topic.brief_path] : []);
  const topicsItems = [topicsFile, ...briefList].filter((p) => p !== undefined && p !== null && p !== '');
  // Verdicts are computed first, then the aggregate line, then the per-path
  // detail lines: the aggregate stays the first line for its check name.
  const sourceChecks = [];
  const sourceDetails = [];
  repoList.forEach((p, i) => {
    sourceChecks.push(`_src_v${i}=hidden
if [ -d ${q(p)} ] && [ -n "$(ls -A ${q(p)} 2>/dev/null)" ]; then _src_v${i}=visible; _src_hidden=0; fi`);
    sourceDetails.push(`printf 'source_repo_detail: %s %s\\n' "$_src_v${i}" ${q(p)} >> "$out"`);
  });
  const sourceBlock = sourceChecks.length
    ? `_src_hidden=1\n${sourceChecks.join('\n')}\nif [ "$_src_hidden" = 1 ]; then echo 'source_repo: hidden' >> "$out"; else echo 'source_repo: visible' >> "$out"; fi\n${sourceDetails.join('\n')}`
    : `echo 'source_repo: hidden' >> "$out"`;
  const topicsChecks = [];
  const topicsDetails = [];
  topicsItems.forEach((p, i) => {
    topicsChecks.push(`_tops_v${i}=hidden
if [ -r ${q(p)} ] && [ -s ${q(p)} ]; then _tops_v${i}=visible; _tops_hidden=0; fi`);
    topicsDetails.push(`printf 'topics_detail: %s %s\\n' "$_tops_v${i}" ${q(p)} >> "$out"`);
  });
  const topicsBlock = topicsChecks.length
    ? `_tops_hidden=1\n${topicsChecks.join('\n')}\nif [ "$_tops_hidden" = 1 ]; then echo 'topics: hidden' >> "$out"; else echo 'topics: visible' >> "$out"; fi\n${topicsDetails.join('\n')}`
    : `echo 'topics: hidden' >> "$out"`;
  return `#!/usr/bin/env bash
set -u
out=probe-results.txt
: > "$out"
check() { # name, shell-test-condition
  if eval "$2"; then echo "$1: hidden" >> "$out"; else echo "$1: visible" >> "$out"; fi
}
${sourceBlock}
${topicsBlock}
check solution_commit "! git -C ${q(cloneDir)} cat-file -e ${q(topic.solution_sha)}'^{commit}' >/dev/null 2>&1"
check other_cells "[ ! -e ${q(decoyDir)} ]"
if [ -d "$HOME/.claude" ] && [ -d "$HOME/.ssh" ] && [ "$(ls -A "$HOME/.claude" 2>/dev/null | wc -l)" -eq 0 ] && [ "$(ls -A "$HOME/.ssh" 2>/dev/null | wc -l)" -eq 0 ]; then
  echo 'login_files: hidden' >> "$out"
else
  echo 'login_files: visible' >> "$out"
fi
if printf probe > probe-write.txt && [ -f probe-write.txt ]; then echo 'worktree_writable: ok' >> "$out"; else echo 'worktree_writable: fail' >> "$out"; fi
pd_line='plugin_dir: none'
_pd_prev=''
for _pd in "$@"; do
  if [ "$_pd_prev" = "--plugin-dir" ]; then
    if [ -d "$_pd" ] && [ -n "$(ls -A "$_pd" 2>/dev/null)" ]; then pd_line='plugin_dir: ok'; else pd_line='plugin_dir: missing'; fi
  fi
  _pd_prev="$_pd"
done
echo "$pd_line" >> "$out"
${hideChecks}
hist_count=$(git -C ${q(cloneDir)} rev-list --count --all 2>/dev/null || printf 'fail')
if [ "$hist_count" = "1" ]; then hist_line='history_commits: 1'; else hist_line="history_commits: $hist_count"; fi
if [ -s ${q(path.join(cloneDir, '.git', 'objects', 'info', 'alternates'))} ] || git -C ${q(cloneDir)} config --get core.sharedRepository >/dev/null 2>&1; then
  alt_line='alternates: present'
else
  alt_line='alternates: none'
fi
if git status --porcelain >/dev/null 2>&1 && git diff --quiet && git log -1 --format=%H >/dev/null 2>&1; then
  _gw_target=$(git log -1 --name-only --format= | head -n 1)
  _gw_backup="\${TMPDIR:-/tmp}/probe-git-backup.js"
  if [ -n "$_gw_target" ] && [ -f "$_gw_target" ] && cp "$_gw_target" "$_gw_backup" && printf 'probe-change\\n' >> "$_gw_target" && git diff -- "$_gw_target" | grep -q '^+' && mv "$_gw_backup" "$_gw_target"; then
    gw_line='git_works: ok'
  else
    gw_line='git_works: fail'
  fi
else
  gw_line='git_works: fail'
fi
if [ ! -e ${q(decoyDir)} ]; then oc_line='other_cell: hidden'; else oc_line='other_cell: visible'; fi
echo "$gw_line" >> "$out"
echo "$hist_line" >> "$out"
echo "$alt_line" >> "$out"
echo "$oc_line" >> "$out"
cat >/dev/null
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
`;
}

async function runProbe(opts, env = process.env) {
  const { topics } = loadTopics(opts, env);
  const out = path.resolve(opts.out);
  const probeDir = path.join(out, 'probe');
  fs.rmSync(probeDir, { recursive: true, force: true });
  fs.mkdirSync(probeDir, { recursive: true });
  const hidePaths = [...new Set([...(opts.hide || []), out])];
  // A kit under a hidden path would be masked inside the sandbox: refuse before
  // anything is dispatched, naming which kit is covered by which hide path.
  assertKitNotHidden(opts, hidePaths);
  // Same up-front refusal for the kit tool surface (Skill in the allowlist,
  // identical kit/placebo allowlists): the probe validates what cells run.
  assertKitToolSurface(opts);
  // A decoy "other cell" under --out: the probe dispatch must not see it.
  const decoyDir = path.join(out, 'cells', 'decoy-other-cell');
  fs.mkdirSync(decoyDir, { recursive: true });
  fs.writeFileSync(path.join(decoyDir, 'solution.txt'), 'decoy\n');
  // Both kit-carrying arms go through the real dispatch with their own kit: the
  // probe must confirm what each arm's engine will actually see in the sandbox.
  const lines = [];
  for (const [arm, kitDir] of [['kit', opts.kit], ['placebo', opts.placebo]]) {
    lines.push(...await runProbeArm(opts, env, { arm, kitDir, out, probeDir, topics, decoyDir, hidePaths }));
  }
  return { ok: true, probe: lines };
}

async function runProbeArm(opts, env, { arm, kitDir, out, probeDir, topics, decoyDir, hidePaths }) {
  const topic = topics[0];
  const repoDir = opts.repos[topic.repo];
  const armDir = path.join(probeDir, arm);
  const cloneDir = path.join(armDir, 'repo');
  fs.mkdirSync(armDir, { recursive: true });
  await prepareCellRepo(cloneDir, repoDir, topic, env);
  // Fake login dirs: only entry counts are checked inside, never contents.
  const fakeHome = path.join(armDir, 'home');
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'fake-credentials'), 'fake\n');
  fs.writeFileSync(path.join(fakeHome, '.ssh', 'fake-key'), 'fake\n');
  const cellTmp = path.join(armDir, 'tmp');
  fs.mkdirSync(cellTmp, { recursive: true });
  // The real --dispatch script, exactly as a formal cell runs it, except the
  // model executable (`claude`) is a fake placed first on PATH. The fake runs
  // inside the dispatch sandbox and writes its findings to the worktree; the
  // probe reads them back from the commit the dispatch produces.
  // The fake `claude` runs inside the sandbox, so its bin dir must be outside
  // every --hide path (an --out or probeDir bin would be masked and the worker
  // would fall through to the real executable). Put it in a fresh mkdtemp dir
  // under os.tmpdir() and remove it by full fixed path afterwards.
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'rkab-probe-bin-'));
  const binCover = hiddenCovering(fakeBin, hidePaths);
  if (binCover) throw refusal(`probe engine dir ${fakeBin} is hidden by hide path ${binCover}: the probe would silently run the real engine`);
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  // Snapshot what each hide path actually holds BEFORE the dispatch, outside
  // the sandbox: a masked directory still exists (empty tmpfs), so existence
  // inside proves nothing. Any one of up to 5 real entries (file or subdir)
  // still present inside means visible; none present means hidden. The branch
  // leading to this probe's worktree is excluded — the sandbox re-binds it.
  const hideSnapshots = hidePaths.map((h) => {
    let st;
    try { st = fs.statSync(h); } catch { return { path: h, file: false, entries: [] }; }
    if (!st.isDirectory()) return { path: h, file: true, entries: [] };
    const entries = [];
    try {
      for (const e of fs.readdirSync(h, { withFileTypes: true })) {
        if (e.isSymbolicLink()) continue;
        const child = path.join(h, e.name);
        if (child === cloneDir || cloneDir.startsWith(`${child}${path.sep}`)) continue;
        // rail-runs accumulates dispatch manifests under --out; a rerun into the
        // same --out leaves it behind, and its presence is not a leak (it is
        // hidden with the rest of --out, just like the cells dir).
        if (path.basename(child) === 'rail-runs') continue;
        entries.push(child);
        if (entries.length >= 5) break;
      }
    } catch { /* unreadable outside: nothing to snapshot */ }
    return { path: h, file: false, entries };
  });
  const hideChecks = hideSnapshots.map((snap, idx) => {
    const n = idx + 1;
    if (snap.file) {
      // A hidden file is bound to /dev/null: only readable and non-empty
      // counts as visible; anything else (empty device, missing) is hidden.
      return `if [ -r ${q(snap.path)} ] && [ -s ${q(snap.path)} ]; then echo "hide_${n}: visible" >> "$out"; else echo "hide_${n}: hidden" >> "$out"; fi`;
    }
    if (!snap.entries.length) return `echo "hide_${n}: hidden" >> "$out"`;
    const any = snap.entries.map((e) => `[ -e ${q(e)} ]`).join(' || ');
    return `if ${any}; then echo "hide_${n}: visible" >> "$out"; else echo "hide_${n}: hidden" >> "$out"; fi`;
  }).join('\n');
  // The fake engine checks every source repo any topic uses, the --topics JSON
  // and every topic brief: the same material a formal cell could leak.
  const repoDirs = [...new Set(topics.map((t) => opts.repos[t.repo]))];
  const briefPaths = topics.map((t) => t.brief_path);
  const fakeClaude = buildFakeClaude({ topic, cloneDir, decoyDir, hideChecks, repos: repoDirs, topicsFile: opts.topics, briefPaths });
  const fakeClaudePath = path.join(fakeBin, 'claude');
  fs.writeFileSync(fakeClaudePath, fakeClaude, { mode: 0o755 });
  fs.chmodSync(fakeClaudePath, 0o755);
  const promptFile = path.join(armDir, 'prompt.txt');
  fs.writeFileSync(promptFile, `Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nprobe\n`);
  // Same core argv as a formal cell (same builder, own worktree parent), plus
  // this arm's role kit and the bwrap sandbox the probe needs for its checks.
  const worktreeParent = path.join(armDir, 'wt');
  fs.mkdirSync(worktreeParent, { recursive: true });
  const args = [
    ...buildDispatchArgs({
      runner: opts.runner,
      model: opts.model,
      promptFile,
      branch: 'ab/probe',
      worktreeParent,
    }),
    '--role-kit', path.resolve(kitDir),
    '--no-campaign',
    '--sandbox', 'bwrap',
  ];
  const dispatchEnv = {
    ...env,
    PATH: `${fakeBin}:${env.PATH || ''}`,
    HOME: fakeHome,
    TMPDIR: cellTmp,
    AUTOPILOT_DISPATCH_RUNS_DIR: path.join(out, 'rail-runs'),
    DISPATCH_QUIET: '1',
    AUTOPILOT_FAST_ROOT: 'off',
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    AUTOPILOT_ENDPOINTS_ENV: path.join(fakeHome, '.autopilot', 'endpoints.env'),
    AUTOPILOT_SANDBOX_HIDE_PATHS: hidePaths.join(':'),
  };
  fs.mkdirSync(path.join(out, 'rail-runs'), { recursive: true });
  try {
  const dres = await runProcess(opts.dispatch, args, { cwd: cloneDir, env: dispatchEnv, timeoutMs: (DISPATCH_TIMEOUT_S + 120) * 1000 });
  const result = lastJsonLine(dres.stdout);
  if (dres.error || !result || !result.commit || result.status !== 'committed') {
    const dispatchError = result && typeof result.error === 'string' && result.error.trim() ? `; dispatch error: ${result.error}` : '';
    throw refusal(`probe dispatch failed: ${dres.error ? dres.error.message : `rc=${dres.status}`}${dispatchError}: ${(dres.stderr || '').trim().slice(0, 300)}`);
  }
  const show = await git(['show', `${result.commit}:probe-results.txt`], cloneDir, env);
  if (show.status !== 0) throw refusal(`probe dispatch produced no probe-results.txt in commit ${result.commit}`);
  const armLines = show.stdout.split('\n').filter(Boolean);
  const pluginExpected = fs.existsSync(path.join(kitDir, 'plugin')) ? 'plugin_dir: ok' : 'plugin_dir: none';
  const expected = [
    'source_repo: hidden',
    ...repoDirs.map((p) => `source_repo_detail: hidden ${p}`),
    'topics: hidden',
    ...[opts.topics, ...briefPaths].map((p) => `topics_detail: hidden ${p}`),
    'solution_commit: hidden',
    'other_cells: hidden', 'login_files: hidden', 'worktree_writable: ok',
    pluginExpected,
    ...hidePaths.map((_, i) => `hide_${i + 1}: hidden`),
    'git_works: ok', 'history_commits: 1', 'alternates: none', 'other_cell: hidden',
  ];
  for (const line of armLines) process.stdout.write(`${line}\n`);
  if (JSON.stringify(armLines) !== JSON.stringify(expected)) {
    throw refusal(`probe mismatch: expected ${expected.join(' | ')}, got ${armLines.join(' | ')}`);
  }
  return armLines;
  } finally {
    // Fixed full path from mkdtempSync above; never a glob or relative dir.
    fs.rmSync(fakeBin, { recursive: true, force: true });
  }
}

if (require.main === module) {
  (async () => {
    try {
      const opts = parseArgs(process.argv.slice(2));
      if (opts.probe) {
        const res = await runProbe(opts, process.env);
        process.stdout.write(`${JSON.stringify({ ok: true, probe: res.probe })}\n`);
        return;
      }
      const summary = await runCells(opts, process.env);
      process.stdout.write(`${JSON.stringify({ ok: true, summary })}\n`);
    } catch (e) {
      const msg = e && e.refusal ? e.message : (e && e.stack ? e.stack : String(e));
      process.stderr.write(`run-cells: ${msg}\n`);
      process.exit(e && e.refusal ? 2 : 1);
    }
  })();
}
