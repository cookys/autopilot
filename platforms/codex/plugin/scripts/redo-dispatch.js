#!/usr/bin/env node
// Re-dispatch a returned fleet task. FLEET_BIN and DISPATCH_HETERO allow isolated testing.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function parseJson(s) {
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('missing JSON object');
  return JSON.parse(s.slice(start, end + 1));
}
function options(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--detach') o.detach = true;
    else if (['--task', '--repo-root', '--base'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) o[key.slice(2)] = args[++i];
    else throw new Error(`invalid argument: ${key}`);
  }
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(o.task || '') || !o['repo-root']) throw new Error('usage: --task <26-character ULID> --repo-root <clone> [--base <ref>] [--detach]');
  if (o.base && (!/^[A-Za-z0-9_]/.test(o.base) || o.base.includes('..'))) throw new Error('invalid base ref');
  return o;
}
function textOf(x) {
  if (typeof x === 'string') return x;
  if (!x || typeof x !== 'object') return '';
  return [x.note, x.text, x.content, x.output, x.failure_output].filter(v => typeof v === 'string').join('\n');
}
function main() {
  const o = options(process.argv.slice(2));
  const start = Date.now();
  if (o.detach) {
    const dir = path.join(process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot'), 'state', 'redo-dispatch');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const log = path.join(dir, `${o.task}-${start}.log`);
    const fd = fs.openSync(log, 'a', 0o600);
    const child = spawn(process.execPath, [__filename, ...process.argv.slice(2).filter(a => a !== '--detach')], { detached: true, stdio: ['ignore', fd, fd] });
    child.unref(); fs.closeSync(fd);
    console.log(JSON.stringify({ task: o.task, pid: child.pid, log, started_at_ms: start }));
    return;
  }
  const fleet = spawnSync(process.env.FLEET_BIN || 'fleet', ['task', 'show', o.task, '--json'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (fleet.error || fleet.status !== 0) throw new Error(`fleet task show failed: ${fleet.error?.message || fleet.status}`);
  const data = parseJson(fleet.stdout);
  const task = data.task && typeof data.task === 'object' ? data.task : data;
  const events = [...(Array.isArray(task.journal) ? task.journal : []), ...(Array.isArray(task.comments) ? task.comments : [])];
  const time = e => Date.parse(e.created_at || e.timestamp || e.at || e.updated_at || '') || 0;
  events.sort ( (a, b) => time(a) - time(b));
  const relevant = events.filter(e => /reopen|failed|ruling|result/i.test([e.type, e.event, e.action, e.result, e.status, e.tag, ...(Array.isArray(e.tags) ? e.tags : []), textOf(e)].join(' ')));
  const reason = relevant.length ? relevant[relevant.length - 1] : task.result;
  const all = [textOf(task.result), ...events.map(textOf)].filter(Boolean);
  let base = o.base;
  if (!base) {
    for (const s of all.slice().reverse()) {
      const match = s.match(/^Subject:\s*[^\s@]+@([0-9a-f]{7,40})\b/im);
      if (match) { base = match[1]; break; }
    }
  }
  if (!base) {
    for (const s of events.map(textOf).reverse()) {
      const match = s.match(/(?:branch|分支)\s*[:：]\s*[`"']?([A-Za-z0-9_][\w./-]*)/i);
      const candidate = match?.[1].replace(/\.+$/, '');
      if (candidate && !candidate.includes('..')) { base = candidate; break; }
    }
  }
  base ||= 'origin/develop';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-dispatch-'));
  const brief = path.join(dir, 'brief');
  fs.writeFileSync(brief, `Fleet-Task: ${o.task}\n\n${task.body || task.description || ''}\n\n退回原因與失敗輸出：\n${textOf(reason)}\n${textOf(task.result)}\n\n逐條修正；每條補上撤銷修正就會失敗的測試；不放寬閘門；最後一行 SCOPE: <改動檔>。\n禁止讀取使用者設定目錄、憑證、端點環境檔或轉錄。\n`, { mode: 0o600 });
  const branch = `redo/${o.task.slice(0, 10).toLowerCase()}-${Math.floor(start / 1000)}`;
  const attempts = [];
  try {
    for (const model of ['qwen4-a3b', 'qwen-local']) {
      const args = ['--fleet-task', o.task, '--branch', branch, '--base', base, '--prompt-file', brief, '--repo-root', o['repo-root'], '--runner', 'local', '--model', model, '--timeout', '1800', '--no-campaign'];
      if (model === 'qwen-local') args.push('--effort', 'medium');
      const run = spawnSync(process.env.DISPATCH_HETERO || path.join(__dirname, 'dispatch-hetero.sh'), args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      let result;
      try {
        if (run.error || run.status !== 0) throw run.error || new Error(`dispatch exited ${run.status}: ${run.stderr || ''}`);
        result = parseJson(run.stdout || '');
      } catch (_) { result = { status: 'failure', commit: null }; }
      // Only a committed attempt ends the chain: any other outcome, or a status that is not a
      // string, falls back to the next engine.
      const status = typeof result.status === 'string' ? result.status : 'failure';
      attempts.push({ model, status, commit: result.commit || null });
      if (status === 'committed') break;
    }
    console.log(JSON.stringify({ task: o.task, attempts, branch, started_at_ms: start, ended_at_ms: Date.now() }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
try { main(); } catch (e) { console.error(`redo-dispatch: ${e.message}`); process.exitCode = 1; }
