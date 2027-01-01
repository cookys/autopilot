#!/usr/bin/env node
'use strict';

/**
 * Read-only fleet task acceptance (scripts/verify-tasks.js).
 *
 * One JSONL row per task. Workers are grok-4.7 low, or a local cc-shim
 * engine (qwen4-a3b / qwen-local). No Claude model. No worktree and
 * no commit. Fleet writes run only with --apply.
 *
 * Readonly launch matches scripts/dispatch-review.sh:
 *   grok: --prompt-file --cwd <scratch> --model grok-4.7 --reasoning-effort low
 *         --no-alt-screen --output-format plain --disable-web-search
 *         (no --always-approve)
 *   cc-shim: resolve-endpoint.sh <name> then claude -p with
 *         ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN and --endpoint <name>
 *         (runner args unchanged, including --tools Bash).
 * The script runs the git probes itself (spawnSync argv, no shell). The
 * worker has no commands to run and judges only those probe results.
 *
 * Contract: this header. Tests: scripts/tests/verify-tasks.test.js.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { BUILTIN_LOCAL_ENGINES } = require('./lib/model-params');
const ENGINES = {
  grok: { runner: 'grok', model: 'grok-4.7', endpoint: null },
  ...Object.fromEntries(Object.entries(BUILTIN_LOCAL_ENGINES).map(([k, v]) => [k, { ...v }])),
};

// Pool-aware engine resolution (Fleet-Task 01MB59Z2VY974P9EYPD9DQMZCH): when the model
// table is readable, qwen4/27b take model and endpoint from the row serving their model
// string (a row that keeps the old name only as an alias serves its own model, never the
// retired name), and an engine whose model has no row
// is treated as a nonexistent engine name. Any published table name is also accepted
// as an engine (runner cc-shim, model and endpoint from its row). When the table is
// unreadable (builtin), the literals above stand unchanged.
const { localSeat } = require('./lib/model-pool');
const { paramsFor } = require('./lib/model-params');

function poolEngineHit(name) {
  // A blank name would ask localSeat for the default seat; it is not an engine name.
  if (!String(name || '').trim()) return null;
  try {
    const { readable, seat } = localSeat(name);
    return readable && seat ? seat : null;
  } catch {
    return null;
  }
}

function applyPoolEngines() {
  let readable = false;
  try { readable = localSeat('').readable; } catch { readable = false; }
  if (!readable) return; // builtin: the literals stand
  for (const name of ['qwen4', '27b']) {
    const spec = ENGINES[name];
    if (!spec) continue;
    const hit = poolEngineHit(spec.model);
    if (hit) Object.assign(spec, { model: hit.model, endpoint: hit.endpoint });
    else delete ENGINES[name]; // no row serves this engine's model: the name does not exist
  }
}

const EQ_PHRASE = /班車讀回通過|live\s*==\s*tip/i;
const VERDICTS = new Set(['verified', 'not_met', 'cannot_verify', 'no_artifact']);
const SHA_OK = /^[0-9a-f]{7,40}$/i;
const BRANCH_OK = /^[A-Za-z0-9._/-]{1,120}$/;
const PROBE_TIMEOUT_MS = 20000;
const PROBE_CLIP = 4000;
const SHOW_CLIP = 1500;
// `fleet task comment` accepts at most 4,000 bytes of text.
const NOT_MET_COMMENT_BYTES = 4000;

/**
 * Clip to a UTF-8 byte budget on a character boundary, never splitting a
 * multibyte character. The comment cap is bytes, so clipping by code unit
 * (as clipText does) can overrun it.
 */
function clipBytes(text, limit) {
  const s = String(text || '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= limit) return s;
  let end = limit;
  // Walk back off a trailing continuation byte (10xxxxxx) to the lead byte.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function usage() {
  return [
    'Usage: node scripts/verify-tasks.js --list <tsv> --out <jsonl> [--limit N] [--jobs 8]',
    '       [--engine grok|qwen4|27b|<published model-table name>] [--repos name=path ...] [--live name=<sha-or-ref> ...]',
    '       [--timeout-sec 600] [--apply]',
    'Without --apply, fleet write commands are printed in the row and not executed.',
    '--live is repeatable. A named repo uses that commit instead of checkout HEAD.',
    'Resolution is `git rev-parse --verify <value>^{commit}`; failure exits the run.',
  ].join('\n');
}

function parseArgs(argv) {
  const out = {
    list: null, out: null, limit: null, jobs: 8, engine: 'grok',
    repos: {}, live: {}, timeoutSec: 600, apply: false,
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
    if (a === '--live') {
      const eq = String(next || '').indexOf('=');
      if (eq <= 0) throw new Error('--live needs name=<sha-or-ref>');
      out.live[next.slice(0, eq)] = next.slice(eq + 1);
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
  for (const c of comments) {
    if (!c) continue;
    parts.push(typeof c === 'string' ? c : String((c.body || c.text) || ''));
  }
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
 * @returns {{bin:string,args:string[],env:object,endpoint:string|null,runner:string,cwd:string}}
 */
function buildReadonlyRunner({ engine, promptFile, cwd, baseUrl, token }) {
  const spec = ENGINES[engine];
  if (!spec) throw new Error(`unknown engine: ${engine}`);
  const override = process.env.VERIFY_TASKS_WORKER || '';
  if (spec.runner === 'grok') {
    return {
      runner: 'grok',
      endpoint: null,
      cwd,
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
  const effort = paramsFor(spec.model).params.effort;
  return {
    runner: 'cc-shim',
    endpoint: spec.endpoint,
    cwd,
    bin: override || 'claude',
    args: [
      '-p',
      '--model', spec.model,
      ...(effort ? ['--effort', effort] : []),
      '--setting-sources', 'project',
      '--strict-mcp-config',
      '--tools', 'Bash',
      '--endpoint', spec.endpoint,
    ],
    env: {
      ANTHROPIC_BASE_URL: baseUrl || '',
      ANTHROPIC_AUTH_TOKEN: token || '',
      VERIFY_TASKS_PROMPT_FILE: promptFile,
      // auto-update off: --setting-sources project reads no user settings
      // (Fleet-Task 01MAD3WH9H4FGKWFCME0H944AR).
      DISABLE_AUTOUPDATER: '1',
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

function gitBin() {
  return process.env.VERIFY_TASKS_GIT || 'git';
}

function gitRevParse(repoPath) {
  const r = spawnSync(gitBin(), ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (r.status !== 0) return '';
  return (r.stdout || '').trim();
}

// Full commit from an explicit --live value. Empty string means fail closed (do not use HEAD).
function gitRevParseVerify(repoPath, rev) {
  const r = spawnSync(gitBin(), ['-C', repoPath, 'rev-parse', '--verify', `${rev}^{commit}`], { encoding: 'utf8' });
  if (r.status !== 0) return '';
  return (r.stdout || '').trim();
}

function resolveLiveMaps(repos, pins) {
  const live = {};
  const liveSource = {};
  const pinned = pins || {};
  for (const name of Object.keys(pinned)) {
    if (!Object.prototype.hasOwnProperty.call(repos, name)) {
      throw new Error(`--live ${name} has no matching --repos entry`);
    }
  }
  for (const [name, repoPath] of Object.entries(repos || {})) {
    if (Object.prototype.hasOwnProperty.call(pinned, name)) {
      const spec = String(pinned[name] ?? '');
      const sha = gitRevParseVerify(repoPath, spec);
      if (!sha) throw new Error(`--live ${name}=${spec} did not resolve to a commit`);
      live[name] = sha;
      liveSource[name] = 'flag';
    } else {
      live[name] = gitRevParse(repoPath);
      liveSource[name] = 'checkout_head';
    }
  }
  return { live, liveSource };
}

function doneWhenItemText(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    if (typeof item.text === 'string') return item.text;
    if (typeof item.title === 'string') return item.title;
    if (typeof item.desc === 'string') return item.desc;
    return JSON.stringify(item);
  }
  return JSON.stringify(item);
}

function formatDoneWhen(done) {
  if (typeof done === 'string') return done;
  if (done == null || done === '') return '';
  if (Array.isArray(done)) {
    const bullets = done.map((item) => `- ${doneWhenItemText(item)}`).join('\n');
    return bullets ? `\n${bullets}` : '';
  }
  if (typeof done === 'object') return JSON.stringify(done);
  return String(done);
}

function clipText(text, limit) {
  const s = String(text || '');
  if (s.length <= limit) return s;
  return s.slice(0, limit);
}

function branchOk(name) {
  const s = String(name || '');
  return BRANCH_OK.test(s) && !s.startsWith('-');
}

function runGitProbe(repo, args, limit) {
  const bin = gitBin();
  const argv = [bin, '-C', repo, ...args];
  const r = spawnSync(bin, ['-C', repo, ...args], {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
  });
  const output = clipText(`${r.stdout || ''}${r.stderr || ''}`, limit);
  const code = typeof r.status === 'number' ? r.status : 124;
  return { argv, code, output };
}

/**
 * Fixed read-only git probes. argv form only (no shell). Invalid sha or
 * branch text from the task is skipped so it cannot become an argument.
 * @returns {{id:string,cmd:string,subcmd:string,code:number,output:string}[]}
 */
function collectProbes(task, artifacts, repos, live) {
  const probes = [];
  const shas = [...new Set((artifacts && artifacts.shas) || [])].filter((s) => SHA_OK.test(String(s)));
  const branches = [...new Set((artifacts && artifacts.branches) || [])].filter((b) => branchOk(b));
  const taskId = String((task && (task.task_id || task.id)) || '');
  const add = (ran) => {
    const id = `p${probes.length + 1}`;
    const cIdx = ran.argv.indexOf('-C');
    const subcmd = cIdx >= 0 ? String(ran.argv[cIdx + 2] || '') : '';
    probes.push({ id, cmd: ran.argv.join(' '), subcmd, code: ran.code, output: ran.output });
    return ran;
  };
  for (const [name, repo] of Object.entries(repos || {})) {
    const liveSha = live && live[name] != null ? String(live[name]) : '';
    let grepHits = [];
    if (taskId) {
      const logged = add(runGitProbe(repo, ['log', '--all', '--format=%H %s', '-n', '20', '--fixed-strings', `--grep=${taskId}`], PROBE_CLIP));
      if (logged.code === 0) {
        for (const line of logged.output.split(/\n/)) {
          const sha = line.trim().split(/\s+/)[0];
          if (SHA_OK.test(sha)) grepHits.push(sha);
        }
      }
    }
    grepHits = [...new Set(grepHits)].slice(0, 5);
    const ancestor = (rev) => {
      if (!liveSha) return;
      add(runGitProbe(repo, ['merge-base', '--is-ancestor', rev, liveSha], PROBE_CLIP));
    };
    for (const sha of shas) {
      const exists = add(runGitProbe(repo, ['cat-file', '-e', `${sha}^{commit}`], PROBE_CLIP));
      if (exists.code === 0) {
        ancestor(sha);
        add(runGitProbe(repo, ['show', '--stat', '--format=%H%n%s', '-n', '1', sha], SHOW_CLIP));
      }
    }
    for (const branch of branches) {
      const exists = add(runGitProbe(repo, ['rev-parse', '--verify', '--quiet', branch], PROBE_CLIP));
      if (exists.code === 0) ancestor(branch);
    }
    for (const sha of grepHits) ancestor(sha);
  }
  return probes;
}

function probesHaveMaterial(artifacts, probes) {
  const shaOk = ((artifacts && artifacts.shas) || []).some((s) => SHA_OK.test(String(s)));
  const brOk = ((artifacts && artifacts.branches) || []).some((b) => branchOk(b));
  const grepHit = (probes || []).some((p) => /\blog\b/.test(p.cmd) && p.code === 0 && /^[0-9a-f]{7,40}\b/im.test(p.output));
  return shaOk || brOk || grepHit;
}

function requireProbeEvidence(judged, probes) {
  if (!judged || judged.verdict !== 'verified') return judged;
  const evidence = Array.isArray(judged.evidence) ? judged.evidence : [];
  const ok = evidence.some((e) => {
    if (!e || e.probe_id == null) return false;
    const hit = (probes || []).find((p) => p.id === e.probe_id);
    if (!hit || hit.code !== 0) return false;
    if (hit.subcmd === 'log') return /^[0-9a-f]{7,40}\b/im.test(hit.output || '');
    return true;
  });
  if (!ok) return { ...judged, verdict: 'cannot_verify', reason: 'evidence_not_from_probe' };
  return judged;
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
    // No correction child task: a not_met row is fixed on the original task
    // with its existing commits. Comment what is still missing, then clear the
    // wait so the original returns to running on its current assignee.
    const prefix = '[verify-tasks not_met] 沿用本單與既有提交修正，缺：';
    // `fleet task comment <id> <text>` takes the text as argv (no stdin form)
    // and caps the body at 4,000 bytes, so the missing list is clipped.
    const text = clipBytes(`${prefix}${judged.missing || ''}`, NOT_MET_COMMENT_BYTES);
    actions.push({ argv: ['task', 'comment', id, text], note: 'reopen on original' });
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

function workerPrompt(row, task, artifacts, live, probes) {
  const lines = [
    `TASK ${row.task_id}`,
    '你沒有任何工具，不要嘗試執行指令；只根據下列探測結果判斷。',
    'You have no tools. Do not try to run any command. Judge only from the probe results below.',
    `Title: ${task.title || ''}`,
    `Done when: ${formatDoneWhen(task.done_when)}`,
    `Requester: ${row.requester}`,
    `Commits: ${(artifacts.shas || []).join(' ') || '(none)'}`,
    `Branches: ${(artifacts.branches || []).join(' ') || '(none)'}`,
    `Live SHAs: ${JSON.stringify(live)}`,
    'Reply with one JSON object only:',
    '{"verdict":"verified|not_met|cannot_verify|no_artifact","evidence":[{"probe_id":"p1","cmd":"...","output_summary":"...","at":"ISO"}],"live":{"repo":"sha"},"missing":"...","measured":"...","wait_event":"...","reason":"..."}',
    'Every evidence item must set probe_id to one of the probe ids below and output_summary must quote a fragment of that probe output.',
    'A verified verdict needs at least one evidence item whose probe_id is a real probe with code 0, and whose output_summary is real probe output, not only "班車讀回通過" or "live == tip".',
    'PROBES:',
  ];
  for (const p of probes || []) {
    lines.push(`PROBE ${p.id} code=${p.code}`);
    lines.push(`cmd: ${p.cmd}`);
    lines.push('output:');
    lines.push(p.output);
    lines.push('---');
  }
  return lines.join('\n');
}

function runWorker(launch, promptFile, timeoutSec) {
  return new Promise((resolve) => {
    const child = spawn(launch.bin, launch.args, {
      cwd: launch.cwd,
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
    const resolvedEarly = opts.resolvedLive || resolveLiveMaps(opts.repos, opts.live);
    const record = closedRecord(row, 'cannot_verify', 'task_show_failed');
    record.live = resolvedEarly.live;
    record.live_source = resolvedEarly.liveSource;
    return record;
  }
  const task = parseTaskShow(show.stdout || '');
  if (task.requester && !row.requester) row.requester = String(task.requester);
  const artifacts = artifactsFromTask(task);
  const resolved = opts.resolvedLive || resolveLiveMaps(opts.repos, opts.live);
  const live = resolved.live;
  const liveSource = resolved.liveSource;
  const stamp = (record) => {
    record.live_source = liveSource;
    if (record.live == null) record.live = live;
    return record;
  };
  const probes = collectProbes({ ...task, task_id: row.task_id }, artifacts, opts.repos, live);
  if (!probesHaveMaterial(artifacts, probes)) {
    return stamp({
      task_id: row.task_id,
      seat: row.seat,
      requester: row.requester,
      verdict: 'no_artifact',
      reason: 'no_commit_or_branch',
      worker_spawned: false,
      needs_pm_accept: false,
      planned: [],
    });
  }
  const ep = resolveEndpoint(ENGINES[opts.engine].endpoint);
  if (ENGINES[opts.engine].endpoint && !ep.baseUrl && !process.env.VERIFY_TASKS_WORKER) {
    return stamp(closedRecord(row, 'cannot_verify', 'endpoint_unresolved'));
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-'));
  let judged;
  try {
    const promptFile = path.join(scratch, 'prompt.txt');
    fs.writeFileSync(promptFile, workerPrompt(row, task, artifacts, live, probes));
    const launch = buildReadonlyRunner({
      engine: opts.engine,
      promptFile,
      cwd: scratch,
      baseUrl: ep.baseUrl,
      token: ep.token,
    });
    const ran = await runWorker(launch, promptFile, opts.timeoutSec);
    if (ran.timedOut) {
      judged = { verdict: 'cannot_verify', reason: 'timeout', evidence: [] };
    } else {
      const parsed = extractJsonObject(ran.out);
      if (!parsed) {
        judged = {
          verdict: 'cannot_verify',
          reason: 'bad_worker_output',
          evidence: [],
          raw_tail: `${String(ran.out || '').slice(-600)}${ran.err ? `\n${String(ran.err).slice(-300)}` : ''}`,
        };
      } else judged = requireProbeEvidence(enforceVerdict(parsed), probes);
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
    live_source: liveSource,
    planned: planned.actions.map((a) => a.argv.join(' ')),
  };
  if (judged.reason === 'bad_worker_output') record.raw_tail = judged.raw_tail || '';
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
  applyPoolEngines();
  if (!ENGINES[opts.engine]) {
    // A published table name is a valid engine name when the table is readable:
    // runner cc-shim, model and endpoint from its row.
    const hit = poolEngineHit(opts.engine);
    if (hit) ENGINES[opts.engine] = { runner: 'cc-shim', model: hit.model, endpoint: hit.endpoint };
  }
  if (!ENGINES[opts.engine]) {
    process.stderr.write(`unknown --engine ${opts.engine}\n`);
    return 2;
  }
  try {
    opts.resolvedLive = resolveLiveMaps(opts.repos, opts.live);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    return 1;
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
  enforceVerdict, buildReadonlyRunner, planActions, runWorker, ENGINES, extractJsonObject,
  applyActions, gitRevParse, gitRevParseVerify, resolveLiveMaps, collectProbes, requireProbeEvidence, probesHaveMaterial,
  formatDoneWhen, workerPrompt,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exitCode = 1;
  });
}
