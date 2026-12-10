#!/usr/bin/env node
'use strict';

/**
 * Read-only fleet task acceptance (scripts/verify-tasks.js).
 *
 * One JSONL row per task. Workers are grok-4.7 low, or a local cc-shim
 * engine (Qwen4-35B-A3B / qwen-local). No Claude model. No worktree and
 * no commit. Fleet writes run only with --apply.
 *
 * Readonly launch matches scripts/dispatch-review.sh:
 *   grok: --prompt-file --cwd <scratch> --model grok-4.7 --reasoning-effort low
 *         --no-alt-screen --output-format plain --disable-web-search
 *         (no --always-approve)
 *   cc-shim: resolve-endpoint.sh <name> then claude -p with
 *         ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN and --endpoint <name>
 *         (review uses --tools ""; this worker keeps Bash so it can run
 *         the read-only checks named in the prompt).
 *
 * Contract: this header. Tests: scripts/tests/verify-tasks.test.js.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ENGINES = {
  grok: { runner: 'grok', model: 'grok-4.7', endpoint: null },
  qwen4: { runner: 'cc-shim', model: 'Qwen4-35B-A3B', endpoint: 'qwen4_35b_local' },
  '27b': { runner: 'cc-shim', model: 'qwen-local', endpoint: 'qwen_local' },
};

const EQ_PHRASE = /班車讀回通過|live\s*==\s*tip/i;
const VERDICTS = new Set(['verified', 'not_met', 'cannot_verify', 'no_artifact']);

function usage() {
  return [
    'Usage: node scripts/verify-tasks.js --list <tsv> --out <jsonl> [--limit N] [--jobs 8]',
    '       [--engine grok|qwen4|27b] [--repos name=path ...] [--timeout-sec 600] [--apply]',
    'Without --apply, fleet write commands are printed in the row and not executed.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    list: null, out: null, limit: null, jobs: 8, engine: 'grok',
    repos: {}, timeoutSec: 600, apply: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--apply') { out.apply = true; continue; }
    const next = argv[i + 1];
    if (a === '--list') { out.list = next; i++; continue; }
    if (a === '--out') { out.out = next; i++; continue; }
    if (a === '--limit') { out.limit = Number(next); i++; continue; }
    if (a === '--jobs') { out.jobs = Number(next); i++; continue; }
    if (a === '--engine') { out.engine = next; i++; continue; }
    if (a === '--timeout-sec') { out.timeoutSec = Number(next); i++; continue; }
    if (a === '--repos') {
      const eq = String(next || '').indexOf('=');
      if (eq <= 0) throw new Error('--repos needs name=path');
      out.repos[next.slice(0, eq)] = next.slice(eq + 1);
      i++;
      continue;
    }
    throw new Error(`unknown arg: ${a}`);
  }
  return out;
}

function parseList(text) {
  const rows = [];
  for (const line of text.split(/\n/)) {
    if (!line.trim()) continue;
    const cols = line.split('\t');
    rows.push({
      task_id: (cols[0] || '').trim(),
      seat: (cols[1] || '').trim(),
      done_when_type: (cols[2] || '').trim(),
      has_evidence: (cols[3] || '').trim(),
      requester: (cols[4] || '').trim(),
      other: (cols[5] || '').trim(),
    });
  }
  return rows;
}

function parseTaskShow(stdout) {
  const raw = String(stdout || '').trim();
  if (raw.startsWith('{')) {
    try { return JSON.parse(raw); } catch { /* fall through */ }
  }
  const task = { title: '', done_when: '', requester: '', assignee: '', comments: [] };
  const commentBuf = [];
  for (const line of raw.split(/\n/)) {
    const m = line.match(/^(title|done[-_ ]?when|requester|assignee)\s*:\s*(.*)$/i);
    if (m) {
      const k = m[1].toLowerCase().replace(/[- ]/g, '_');
      const key = k === 'done_when' ? 'done_when' : k;
      task[key] = m[2].trim();
      continue;
    }
    commentBuf.push(line);
  }
  if (commentBuf.length) task.comments = [{ body: commentBuf.join('\n') }];
  return task;
}

function artifactsFromTask(task) {
  const parts = [];
  if (task.commit) parts.push(String(task.commit));
  if (task.sha) parts.push(String(task.sha));
  if (task.branch) parts.push(`branch: ${task.branch}`);
  const comments = Array.isArray(task.comments) ? task.comments : [];
  for (const c of comments) parts.push(typeof c === 'string' ? c : String(c.body || c.text || ''));
  const text = parts.join('\n');
  const shas = [...text.matchAll(/\b([0-9a-f]{7,40})\b/gi)].map((m) => m[1]);
  const branches = [];
  if (task.branch) branches.push(String(task.branch));
  for (const m of text.matchAll(/(?:^|\n)\s*(?:branch|分支)\s*[:：]\s*(\S+)/gi)) branches.push(m[1]);
  return { shas: [...new Set(shas)], branches: [...new Set(branches)], text };
}

function versionEqualityOnly(evidence) {
  const texts = evidence.map((e) => String(e.output_summary || ''));
  if (!texts.some((t) => EQ_PHRASE.test(t))) return false;
  return texts.every((t) => {
    const rest = t
      .replace(/班車讀回通過/g, '')
      .replace(/live\s*==\s*tip/gi, '')
      .replace(/\b[0-9a-f]{7,40}\b/gi, '')
      .replace(/[\s:=_.,\-/'"`]/g, '');
    return rest.length === 0;
  });
}

function enforceVerdict(parsed) {
  const verdict = parsed && parsed.verdict;
  if (!VERDICTS.has(verdict)) {
    const base = parsed && typeof parsed === 'object' ? parsed : {};
    return { ...base, verdict: 'cannot_verify', reason: 'bad_worker_output' };
  }
  if (verdict === 'verified') {
    const evidence = Array.isArray(parsed.evidence) ? parsed.evidence : [];
    if (evidence.length < 1 || evidence.some((e) => !e || !e.cmd || !e.output_summary)) {
      return { ...parsed, verdict: 'not_met', reason: 'incomplete_evidence' };
    }
    if (versionEqualityOnly(evidence)) {
      return { ...parsed, verdict: 'not_met', reason: 'version_equality_only' };
    }
  }
  return parsed;
}

function extractJsonObject(text) {
  const s = String(text || '');
  let found = null;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const c = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try {
            const obj = JSON.parse(s.slice(i, j + 1));
            if (obj && typeof obj === 'object' && VERDICTS.has(obj.verdict)) found = obj;
          } catch { /* keep scanning */ }
          break;
        }
      }
    }
  }
  return found;
}

/**
 * Readonly runner argv, same shape as dispatch-review.sh grok / cc-shim.
 * @returns {{bin:string,args:string[],env:object,endpoint:string|null,runner:string}}
 */
function buildReadonlyRunner({ engine, promptFile, cwd, baseUrl, token }) {
  const spec = ENGINES[engine];
  if (!spec) throw new Error(`unknown engine: ${engine}`);
  const override = process.env.VERIFY_TASKS_WORKER || '';
  if (spec.runner === 'grok') {
    return {
      runner: 'grok',
      endpoint: null,
      bin: override || 'grok',
      args: [
        '--prompt-file', promptFile,
        '--cwd', cwd,
        '--model', spec.model,
        '--reasoning-effort', 'low',
        '--no-alt-screen',
        '--output-format', 'plain',
        '--disable-web-search',
      ],
      env: {},
    };
  }
  return {
    runner: 'cc-shim',
    endpoint: spec.endpoint,
    bin: override || 'claude',
    args: [
      '-p',
      '--model', spec.model,
      '--setting-sources', 'project',
      '--strict-mcp-config',
      '--tools', 'Bash',
      '--endpoint', spec.endpoint,
    ],
    env: {
      ANTHROPIC_BASE_URL: baseUrl || '',
      ANTHROPIC_AUTH_TOKEN: token || '',
      VERIFY_TASKS_PROMPT_FILE: promptFile,
    },
  };
}

function resolveEndpoint(name) {
  if (!name) return { baseUrl: '', token: '' };
  const script = path.join(__dirname, 'resolve-endpoint.sh');
  if (!fs.existsSync(script)) return { baseUrl: '', token: '' };
  const r = spawnSync('bash', [script, name], { encoding: 'utf8' });
  if (r.status !== 0) return { baseUrl: '', token: '' };
  const raw = r.stdout || '';
  const base = (raw.match(/"base_url":"([^"]*)"/) || [])[1] || '';
  const tokenEnv = (raw.match(/"token_env":"([^"]*)"/) || [])[1] || '';
  const token = tokenEnv ? (process.env[tokenEnv] || '') : '';
  let baseUrl = base;
  if (/\/v1\/?$/.test(baseUrl)) baseUrl = baseUrl.replace(/\/v1\/?$/, '');
  return { baseUrl, token };
}

function fleetBin() {
  return process.env.VERIFY_TASKS_FLEET || process.env.FLEET_BIN || 'fleet';
}

function fleetSync(args, input) {
  return spawnSync(fleetBin(), args, { encoding: 'utf8', input: input || undefined });
}

function gitRevParse(repoPath) {
  const bin = process.env.VERIFY_TASKS_GIT || 'git';
  const r = spawnSync(bin, ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (r.status !== 0) return '';
  return (r.stdout || '').trim();
}

function isEventType(t) {
  return /event|事件/.test(String(t || ''));
}
function isCatalogType(t) {
  return /catalog|目錄/.test(String(t || ''));
}

function planActions(row, judged) {
  const id = row.task_id;
  const actions = [];
  if (judged.verdict === 'verified') {
    if (row.requester === 'pm--claude') {
      return { actions, needs_pm_accept: true };
    }
    actions.push({ argv: ['upload', '--stdin'], note: 'evidence blob' });
    actions.push({ argv: ['task', 'done-when', id, 'attach', '1', '<blob>'], note: 'attach evidence' });
    actions.push({
      argv: ['task', 'result', id, 'done'],
      note: 'Used: e2e verify-tasks',
      stdin: `Used: e2e verify-tasks\n${judged.measured || ''}`,
    });
  } else if (judged.verdict === 'not_met') {
    const body = [
      `parent: ${id}`,
      `assignee: ${row.seat}`,
      `missing: ${judged.missing || ''}`,
      `measured: ${judged.measured || ''}`,
      `verify: ${(judged.evidence || []).map((e) => e.cmd).filter(Boolean).join(' | ')}`,
    ].join('\n');
    actions.push({
      argv: ['dispatch', '--parent', id, '--assignee', row.seat || ''],
      stdin: body,
      note: 'correction task',
    });
    actions.push({ argv: ['task', 'progress', id, 'clear-wait', 'verify-tasks not_met'], note: 'clear wait' });
  } else if (judged.verdict === 'cannot_verify') {
    if (isCatalogType(row.done_when_type)) {
      actions.push({ argv: ['task', 'progress', id, 'catalog'], note: 'catalog' });
    } else if (isEventType(row.done_when_type)) {
      actions.push({ argv: ['task', 'progress', id, 'waiting', '--waiting-on', 'external:'], note: 'waiting_on external' });
    }
  }
  return { actions, needs_pm_accept: false };
}

function applyActions(actions, evidenceText) {
  const ran = [];
  let blob = 'blob-unset';
  for (const a of actions) {
    const argv = a.argv.map((x) => (x === '<blob>' ? blob : x));
    let input = a.stdin;
    if (argv[0] === 'upload') input = evidenceText;
    const r = fleetSync(argv, input);
    ran.push({ argv, status: r.status });
    if (r.error || r.status !== 0) break;
    if (argv[0] === 'upload') {
      const ref = (r.stdout || '').trim().split(/\s+/).filter(Boolean).pop();
      if (!ref) break;
      blob = ref;
    }
  }
  return ran;
}

function workerPrompt(row, task, artifacts, live) {
  return [
    `TASK ${row.task_id}`,
    'You are a read-only verifier. Run read-only commands. Do not write files, git commit, push, or any fleet write.',
    `Title: ${task.title || ''}`,
    `Done when: ${task.done_when || ''}`,
    `Requester: ${row.requester}`,
    `Commits: ${artifacts.shas.join(' ') || '(none)'}`,
    `Branches: ${artifacts.branches.join(' ') || '(none)'}`,
    `Live SHAs: ${JSON.stringify(live)}`,
    'Reply with one JSON object only:',
    '{"verdict":"verified|not_met|cannot_verify|no_artifact","evidence":[{"cmd":"...","output_summary":"...","at":"ISO"}],"live":{"repo":"sha"},"missing":"...","measured":"...","wait_event":"...","reason":"..."}',
    'A verified verdict needs at least one evidence item whose output_summary is real command output, not only "班車讀回通過" or "live == tip".',
    'Allowed examples: git merge-base --is-ancestor <commit> <live>, the command named by the task, curl -s, reading a config value.',
  ].join('\n');
}

function runWorker(launch, promptFile, timeoutSec) {
  return new Promise((resolve) => {
    const child = spawn(launch.bin, launch.args, {
      env: { ...process.env, ...launch.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d; if (out.length > 400000) out = out.slice(-200000); });
    child.stderr.on('data', (d) => { err += d; if (err.length > 100000) err = err.slice(-50000); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 500).unref?.();
    }, Math.max(1, timeoutSec) * 1000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ out, err: `${err}\n${e.message}`, timedOut, code: 127 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ out, err, timedOut, code });
    });
    // EPIPE from a worker that died before reading stdin arrives as an async 'error' event; try/catch cannot see it.
    if (child.stdin) child.stdin.on('error', () => {});
    try {
      if (launch.runner === 'cc-shim' && promptFile) child.stdin.end(fs.readFileSync(promptFile));
      else child.stdin.end();
    } catch { /* stdin already closed */ }
  });
}

function closedRecord(row, verdict, reason) {
  return {
    task_id: row.task_id,
    seat: row.seat,
    requester: row.requester,
    verdict,
    reason,
    worker_spawned: false,
    needs_pm_accept: false,
    planned: [],
  };
}

async function verifyOne(row, opts) {
  const show = fleetSync(['task', 'show', row.task_id, '--json']);
  if (show.error || show.status !== 0) {
    return closedRecord(row, 'cannot_verify', 'task_show_failed');
  }
  const task = parseTaskShow(show.stdout || '');
  if (task.requester && !row.requester) row.requester = String(task.requester);
  const artifacts = artifactsFromTask(task);
  if (artifacts.shas.length === 0 && artifacts.branches.length === 0) {
    return {
      task_id: row.task_id,
      seat: row.seat,
      requester: row.requester,
      verdict: 'no_artifact',
      reason: 'no_commit_or_branch',
      worker_spawned: false,
      needs_pm_accept: false,
      planned: [],
    };
  }
  const live = {};
  for (const [name, repoPath] of Object.entries(opts.repos)) live[name] = gitRevParse(repoPath);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-'));
  const promptFile = path.join(scratch, 'prompt.txt');
  fs.writeFileSync(promptFile, workerPrompt(row, task, artifacts, live));
  const ep = resolveEndpoint(ENGINES[opts.engine].endpoint);
  if (ENGINES[opts.engine].endpoint && !ep.baseUrl && !process.env.VERIFY_TASKS_WORKER) {
    return closedRecord(row, 'cannot_verify', 'endpoint_unresolved');
  }
  const launch = buildReadonlyRunner({
    engine: opts.engine,
    promptFile,
    cwd: scratch,
    baseUrl: ep.baseUrl,
    token: ep.token,
  });
  let judged;
  try {
    const ran = await runWorker(launch, promptFile, opts.timeoutSec);
    if (ran.timedOut) {
      judged = { verdict: 'cannot_verify', reason: 'timeout', evidence: [] };
    } else {
      const parsed = extractJsonObject(ran.out);
      if (!parsed) judged = { verdict: 'cannot_verify', reason: 'bad_worker_output', evidence: [] };
      else judged = enforceVerdict(parsed);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const planned = planActions(row, judged);
  const record = {
    task_id: row.task_id,
    seat: row.seat,
    requester: row.requester,
    verdict: judged.verdict,
    reason: judged.reason || '',
    worker_spawned: true,
    needs_pm_accept: planned.needs_pm_accept,
    missing: judged.missing || '',
    measured: judged.measured || '',
    live,
    planned: planned.actions.map((a) => a.argv.join(' ')),
  };
  if (opts.apply && planned.actions.length) {
    const evidenceText = JSON.stringify(judged.evidence || []);
    record.applied = applyActions(planned.actions, evidenceText);
  }
  if (judged.verdict === 'cannot_verify' && isCatalogType(row.done_when_type)) record.catalog = true;
  return record;
}

async function mapPool(items, limit, fn) {
  const n = Math.max(1, limit || 1);
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, () => worker()));
  return results;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) { process.stdout.write(`${usage()}\n`); return 0; }
  if (!opts.list || !opts.out) {
    process.stderr.write(`${usage()}\n`);
    return 2;
  }
  if (!ENGINES[opts.engine]) {
    process.stderr.write(`unknown --engine ${opts.engine}\n`);
    return 2;
  }
  let rows = parseList(fs.readFileSync(opts.list, 'utf8'));
  if (opts.limit != null) rows = rows.slice(0, opts.limit);
  const results = await mapPool(rows, opts.jobs, (row) => verifyOne(row, opts));
  const lines = results.map((r) => JSON.stringify(r)).join('\n') + (results.length ? '\n' : '');
  fs.writeFileSync(opts.out, lines);
  process.stdout.write(lines);
  return 0;
}

module.exports = {
  parseArgs, parseList, parseTaskShow, artifactsFromTask, versionEqualityOnly,
  enforceVerdict, buildReadonlyRunner, planActions, ENGINES, extractJsonObject,
  applyActions, gitRevParse,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exitCode = 1;
  });
}
